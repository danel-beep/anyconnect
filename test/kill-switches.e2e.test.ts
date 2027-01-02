import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import demo from '../src/connectors/builtin/demo.js';
import { ConnectorRegistry } from '../src/connectors/registry.js';
import { defineConnector } from '../src/connectors/sdk.js';
import { findCredential, listCredentials, revokeCredential } from '../src/core/leaked-tokens.js';
import type { Principal } from '../src/core/principal.js';
import { isDatabaseUnavailable } from '../src/db/errors.js';
import { PgListener } from '../src/db/listener.js';
import { killSwitches, users } from '../src/db/schema.js';
import { createLogger } from '../src/logger.js';
import { connectionsCheck, databaseDiskCheck } from '../src/ops/builtin-checks.js';
import { databaseUsage } from '../src/ops/db-size.js';
import { blockingSwitch, type KillSwitch, KillSwitches } from '../src/ops/switches.js';
import {
  ADMIN,
  enableTotp,
  resetDatabase,
  startTestHub,
  TEST_DATABASE_URL,
  TestBrowser,
  type TestHub,
} from './helpers.js';

let sent = 0;
const outbox = defineConnector({
  id: 'outbox',
  name: 'Outbox',
  description: 'Sends things',
  version: '1.0.0',
  actions: (action) => [
    action({
      name: 'send',
      description: 'Sends a message',
      input: z.object({ to: z.string() }),
      risk: 'write',
      run: ({ to }) => {
        sent++;
        return { id: `msg_${sent}`, to };
      },
    }),
    action({
      name: 'archive',
      description: 'Archives a message',
      input: z.object({ id: z.string() }),
      risk: 'write',
      run: ({ id }) => ({ archived: id }),
    }),
    action({
      name: 'list',
      description: 'Lists messages',
      input: z.object({}),
      hints: { readOnly: true },
      run: () => [{ id: '1' }],
    }),
  ],
});

const sw = (key: string, mode: KillSwitch['mode']): KillSwitch => {
  const [connectorId, action] = key === '*' ? [null, null] : key.split(':');
  return {
    key,
    connectorId: connectorId ?? null,
    action: action ?? null,
    mode,
    reason: 'test',
    setBy: 'test',
    createdAt: new Date(),
    expiresAt: null,
  };
};

describe('which switch stops a call', () => {
  const send = { connectorId: 'gmail', action: 'send', risk: 'write' as const };
  const read = { connectorId: 'gmail', action: 'search', risk: 'read' as const };

  it('stops everything when off and only changes when read-only', () => {
    expect(blockingSwitch([sw('gmail', 'off')], read)?.key).toBe('gmail');
    expect(blockingSwitch([sw('gmail', 'read_only')], read)).toBeUndefined();
    expect(blockingSwitch([sw('gmail', 'read_only')], send)?.key).toBe('gmail');
    expect(blockingSwitch([sw('*', 'read_only')], send)?.key).toBe('*');
    expect(blockingSwitch([sw('*', 'read_only')], read)).toBeUndefined();
    expect(blockingSwitch([sw('*', 'off')], read)?.key).toBe('*');
  });

  it('touches only the action, service or services it names; the most specific wins', () => {
    expect(blockingSwitch([sw('gmail:send', 'off')], read)).toBeUndefined();
    expect(blockingSwitch([sw('gmail:send', 'off')], send)?.key).toBe('gmail:send');
    expect(blockingSwitch([sw('slack', 'off')], send)).toBeUndefined();
    expect(blockingSwitch([sw('*', 'off'), sw('gmail:send', 'off')], send)?.key).toBe('gmail:send');
    expect(blockingSwitch([sw('*', 'read_only'), sw('gmail', 'off')], read)?.key).toBe('gmail');
  });
});

describe('emergency switches in the running hub', () => {
  let hub: TestHub;
  let principal: Principal;

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({ connectors: new ConnectorRegistry().register(demo).register(outbox) });
  });
  afterAll(async () => {
    await hub?.close();
  });
  beforeEach(async () => {
    sent = 0;
    await hub.services.db.delete(killSwitches);
    hub.services.switches.invalidate();
    const workspace = (await hub.services.db.query.workspaces.findFirst())!;
    const user = (await hub.services.db.query.users.findFirst())!;
    principal = { kind: 'api_token', userId: user.id, workspaceId: workspace.id, scopes: ['mcp'] };
    const existing = await hub.services.accounts.list(workspace.id);
    if (!existing.some((a) => a.connectorId === 'outbox'))
      await hub.services.accounts.create(workspace.id, {
        connectorId: 'outbox',
        name: 'main',
        label: 'Main',
      });
  });

  const run = async (tool: string, args: Record<string, unknown>) => {
    const catalog = await hub.services.hub.getCatalog(principal);
    return hub.services.hub.callTool(principal, catalog, tool, args);
  };
  const text = (result: { content: unknown }) => JSON.stringify(result.content);
  const set = (input: Partial<Parameters<KillSwitches['set']>[0]>) =>
    hub.services.switches.set({ mode: 'off', reason: 'drill', setBy: 'test', ...input });

  it('refuses every call to a switched-off service before it reaches it, logged and not counted', async () => {
    await set({ connectorId: 'outbox' });
    const result = await run('outbox_send', { to: 'bob' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('turned off Outbox for a while');
    expect(text(result)).not.toContain('drill'); // the admin's reason stays internal
    expect((await run('outbox_list', {})).isError).toBe(true);
    expect(sent).toBe(0);
    const [audit] = await hub.services.hub.recentToolCalls(principal.workspaceId);
    expect(audit).toMatchObject({ toolName: 'outbox_list', status: 'error', outcome: 'switched_off' });
    // The hub's own tools keep working: the user can still see and manage their setup.
    expect((await run('manyplug_list_accounts', {})).isError).toBeFalsy();

    await hub.services.switches.clear('outbox');
    expect((await run('outbox_send', { to: 'bob' })).isError).toBeFalsy();
    expect(sent).toBe(1);
  });

  it('read-only lets reads through and stops changes, per service or everywhere', async () => {
    await set({ connectorId: 'outbox', mode: 'read_only' });
    expect((await run('outbox_list', {})).isError).toBeFalsy();
    expect(text(await run('outbox_send', { to: 'bob' }))).toContain('read-only');
    await hub.services.switches.clear('outbox');

    await set({ mode: 'read_only' });
    expect((await run('outbox_list', {})).isError).toBeFalsy();
    expect(text(await run('outbox_archive', { id: '1' }))).toContain('every connected service');
    expect(sent).toBe(0);
  });

  it('turns off one action and leaves the rest of the service working', async () => {
    await set({ connectorId: 'outbox', action: 'send' });
    expect(text(await run('outbox_send', { to: 'bob' }))).toContain('in Outbox for a while');
    expect((await run('outbox_archive', { id: '1' })).isError).toBeFalsy();
    // In a batch, only the switched-off call fails.
    const batch = await run('manyplug_call_tools', {
      calls: [
        { name: 'outbox_send', arguments: { to: 'bob' } },
        { name: 'outbox_list', arguments: {} },
      ],
    });
    expect(text(batch)).toContain('turned off');
    expect(sent).toBe(0);
  });

  it('turns itself back on when its time is up', async () => {
    await set({ connectorId: 'outbox', expiresAt: new Date(Date.now() + 60_000) });
    expect((await run('outbox_send', { to: 'bob' })).isError).toBe(true);
    await hub.services.db
      .update(killSwitches)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(killSwitches.key, 'outbox'));
    hub.services.switches.invalidate();
    expect((await run('outbox_send', { to: 'bob' })).isError).toBeFalsy();
    expect(await hub.services.switches.list()).toEqual([]);
  });

  it('refuses switches that would do nothing or are unclear', async () => {
    await expect(set({ connectorId: 'gmial' })).rejects.toThrow(/Unknown service/);
    await expect(set({ connectorId: 'outbox', action: 'nope' })).rejects.toThrow(/Unknown service or action/);
    await expect(set({ action: 'send' })).rejects.toThrow(/needs its service/);
    await expect(set({ connectorId: 'outbox', action: 'send', mode: 'read_only' })).rejects.toThrow(
      /only be turned off/,
    );
    await expect(set({ connectorId: 'outbox', reason: '  ' })).rejects.toThrow(/Say why/);
    await expect(set({ connectorId: 'outbox', expiresAt: new Date(Date.now() - 1) })).rejects.toThrow(
      /future/,
    );
    expect(await hub.services.switches.list()).toEqual([]);
  });

  it('pauses background work only for services turned off as a whole', async () => {
    await set({ connectorId: 'outbox', action: 'send' });
    expect(await hub.services.switches.paused('outbox')).toBe(false);
    await set({ connectorId: 'outbox', mode: 'read_only' });
    expect(await hub.services.switches.paused('outbox')).toBe(false);
    await set({ connectorId: 'outbox' });
    expect(await hub.services.switches.paused('outbox')).toBe(true);
    expect(await hub.services.switches.paused('demo')).toBe(false);
    await set({});
    expect(await hub.services.switches.paused('demo')).toBe(true);
  });

  it('says on the status page which services are paused', async () => {
    await set({ connectorId: 'outbox' });
    const check = connectionsCheck({
      db: hub.services.db,
      services: () => new Map([['outbox', 'Outbox']]),
      switchedOff: () => hub.services.switches.pausedServices(),
    });
    expect(await check.run(AbortSignal.timeout(5000))).toEqual({
      status: 'degraded',
      detail: 'Outbox (paused)',
    });
    await hub.services.switches.clear('outbox');
    expect((await check.run(AbortSignal.timeout(5000))).status).toBe('ok');
  });

  it('reaches another process within moments through NOTIFY', async () => {
    const listener = new PgListener({
      connectionString: TEST_DATABASE_URL,
      logger: createLogger({ level: 'silent' }),
    });
    listener.start();
    try {
      const other = new KillSwitches({ db: hub.services.db, listener, ttlMs: 3_600_000 });
      await expect.poll(() => listener.connected).toBe(true);
      expect(await other.paused('outbox')).toBe(false); // cached for an hour from here
      await set({ connectorId: 'outbox' });
      await expect.poll(() => other.paused('outbox')).toBe(true);
      await hub.services.switches.clear('outbox');
      await expect.poll(() => other.paused('outbox')).toBe(false);
    } finally {
      await listener.stop();
    }
  });

  it('finds whose a leaked token is and takes it back', async () => {
    const owner = (await hub.services.db.query.users.findFirst({ where: eq(users.email, ADMIN.email) }))!;
    const deps = {
      db: hub.services.db,
      revokeToken: (w: string, id: string) => hub.services.apiTokens.revoke(w, id),
      revokeGrant: (id: string) => hub.services.oauth.revokeGrantById(id),
    };
    // A personal token.
    const { token: pat } = await hub.services.apiTokens.create({
      workspaceId: principal.workspaceId,
      userId: owner.id,
      name: 'CI script',
      scopes: ['mcp'],
    });
    expect(await findCredential(hub.services.db, pat)).toMatchObject({
      kind: 'personal_token',
      name: 'CI script',
      email: ADMIN.email,
    });
    expect(await revokeCredential(deps, `${pat}\n`)).toMatchObject({ revoked: true });
    expect(await hub.services.apiTokens.verify(pat)).toBeUndefined();

    // An AI app's access token disconnects the whole app, refresh token included.
    const app = await oauthTokens(hub);
    expect((await listCredentials(hub.services.db, owner.id)).map((c) => c.kind)).toContain('ai_app');
    const found = await revokeCredential(deps, app.access);
    expect(found).toMatchObject({ kind: 'ai_app', email: ADMIN.email, revoked: true });
    expect(await hub.services.oauth.verifyAccessToken(app.access)).toBeUndefined();
    const refreshed = await fetch(`${hub.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: app.refresh,
        client_id: app.clientId,
      }),
    });
    expect(refreshed.status).toBe(400);
    expect((await listCredentials(hub.services.db, owner.id)).map((c) => c.kind)).not.toContain('ai_app');

    // A stolen browser cookie ends that session only.
    const browser = new TestBrowser(hub.baseUrl);
    await browser.login();
    const cookie = browser.cookie('ac_session');
    expect(cookie).toBeTruthy();
    expect(await revokeCredential(deps, cookie!)).toMatchObject({ kind: 'browser_session' });
    expect((await browser.request('/app')).status).toBe(302);
    expect(await findCredential(hub.services.db, 'ac_pat_unknown')).toBeUndefined();
  });

  it('shows what fills the database and warns before the disk is full', async () => {
    const usage = await databaseUsage(hub.services.database.pool, 50);
    expect(usage.bytes).toBeGreaterThan(0);
    expect(usage.tables.find((t) => t.name === 'public.tool_calls')?.prunedBy).toContain('activity.prune');
    const size = usage.bytes;
    const check = (limit: number) =>
      databaseDiskCheck(hub.services.database.pool, limit).run(AbortSignal.timeout(5000));
    expect((await check(size * 10)).status).toBe('ok');
    // The size moves a little while the test runs: limits far from the 85% and 95% lines.
    expect(await check(Math.ceil(size / 0.9))).toMatchObject({
      status: 'degraded',
      detail: expect.stringMatching(/^(89|90|91)% full/),
    });
    expect((await check(Math.ceil(size / 0.99))).status).toBe('down');
    // A write refused because the disk is full is an outage (503, retry), not a bug.
    expect(isDatabaseUnavailable(Object.assign(new Error('could not extend file'), { code: '53100' }))).toBe(
      true,
    );
  });

  // Last: it turns on the admin's second factor, which the sign-ins above do without.
  it('is set and cleared from the admin System page, and logged', async () => {
    const admin = new TestBrowser(hub.baseUrl);
    await admin.login();
    await enableTotp(admin);
    const page = await (await admin.request('/admin/system')).text();
    expect(page).toContain('id="switches"');
    const { csrf } = TestBrowser.hiddenInputs(page);
    const post = await admin.request('/admin/switches', {
      form: { csrf: csrf!, service: 'outbox', action: '', mode: 'read_only', reason: 'drill', hours: '2' },
    });
    expect(post.status).toBe(303);
    const [row] = await hub.services.switches.list();
    expect(row).toMatchObject({ key: 'outbox', mode: 'read_only', setBy: ADMIN.email });
    expect(row!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 3_500_000);
    const shown = await (await admin.request('/admin/system')).text();
    expect(shown).toContain('data-switches');
    expect(shown).toContain('drill');

    const clear = await admin.request('/admin/switches/clear', { form: { csrf: csrf!, key: 'outbox' } });
    expect(clear.status).toBe(303);
    expect(await hub.services.switches.list()).toEqual([]);
    const log = await (await admin.request('/admin/audit')).text();
    expect(log).toContain('Выключил для всех');
    expect(log).toContain('Снова включил для всех');
    // A bad form changes nothing and says why.
    const bad = await admin.request('/admin/switches', {
      form: { csrf: csrf!, service: 'outbox', action: 'send', mode: 'read_only', reason: 'x', hours: '' },
    });
    expect(bad.status).toBe(303);
    expect(await hub.services.switches.list()).toEqual([]);
  });
});

async function oauthTokens(hub: TestHub): Promise<{ access: string; refresh: string; clientId: string }> {
  const registration = (await (
    await fetch(`${hub.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://app.example/cb'], token_endpoint_auth_method: 'none' }),
    })
  ).json()) as { client_id: string };
  const verifier = 'v'.repeat(50);
  const url = new URL('/oauth/authorize', hub.baseUrl);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: registration.client_id,
    redirect_uri: 'https://app.example/cb',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  const callback = await new TestBrowser(hub.baseUrl).authorize(url);
  const tokens = (await (
    await fetch(`${hub.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: callback.searchParams.get('code')!,
        code_verifier: verifier,
        client_id: registration.client_id,
      }),
    })
  ).json()) as { access_token: string; refresh_token: string };
  return { access: tokens.access_token, refresh: tokens.refresh_token, clientId: registration.client_id };
}
