import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createBuiltinRegistry } from '../src/connectors/index.js';
import { defineConnector } from '../src/connectors/sdk.js';
import { AccountKeyring } from '../src/core/account-keys.js';
import type { Principal } from '../src/core/principal.js';
import { accounts, standingApprovals } from '../src/db/schema.js';
import { newId } from '../src/lib/ids.js';
import { FakeInternet } from './e2e/fake-internet.js';
import { resetDatabase, resultJson, startTestHub, TestBrowser, type TestHub } from './helpers.js';

/**
 * Accounts and saved calls from earlier releases, end to end through the hub (docs/CONNECTORS.md,
 * «Версии схемы»): carried over when they are read, or marked "sign in again" with the reason, for
 * the AI and in the panel; renamed actions keep working in saved rules, triggers and held-back calls.
 */

const sent: Array<{ chat: string; text: string }> = [];

/** A service whose `post` action became `send` (and `to` became `chat`) in version 2. */
const chat = defineConnector({
  id: 'chat',
  name: 'Chat',
  description: 'Test messenger',
  version: '2.0.0',
  migrations: [
    {
      note: 'post renamed to send, its "to" is now "chat"',
      renamedActions: { post: 'send' },
      inputs: { send: ({ to, ...rest }) => (to === undefined ? rest : { ...rest, chat: to }) },
    },
  ],
  actions: (action) => [
    action({
      name: 'send',
      description: 'Sends a message',
      input: z.object({ chat: z.string(), text: z.string() }),
      risk: 'write',
      run: ({ chat, text }) => {
        sent.push({ chat, text });
        return { ok: true };
      },
    }),
    action({
      name: 'read',
      description: 'Reads messages',
      input: z.object({}),
      hints: { readOnly: true },
      run: () => [],
    }),
  ],
});

describe('accounts and calls saved by earlier releases', () => {
  let hub: TestHub;
  let principal: Principal;
  let workspaceId: string;
  const internet = new FakeInternet();

  const call = async (tool: string, args: Record<string, unknown>, who: Principal = principal) =>
    hub.services.hub.callTool(who, await hub.services.hub.getCatalog(who), tool, args);
  const text = (result: { content: unknown }) => JSON.stringify(result.content);

  /** Makes an account look as an earlier release saved it: older settings and credentials, no version. */
  async function age(id: string, config: Record<string, unknown>, credentials: Record<string, unknown>) {
    const row = (await hub.services.db.query.accounts.findFirst({ where: eq(accounts.id, id) }))!;
    const keyring = new AccountKeyring(hub.services.secrets, hub.services.secrets);
    await hub.services.db
      .update(accounts)
      .set({
        config,
        credentialsEncrypted: keyring.encryptCredentials(row, keyring.openKey(row), credentials),
        schemaVersion: null,
      })
      .where(eq(accounts.id, id));
  }
  const reload = async (id: string) =>
    (await hub.services.db.query.accounts.findFirst({ where: eq(accounts.id, id) }))!;
  const credentialsOf = async (id: string) => {
    const row = await reload(id);
    return new AccountKeyring(hub.services.secrets, hub.services.secrets).decryptCredentials(
      row,
      row.credentialsEncrypted!,
    );
  };

  beforeAll(async () => {
    await resetDatabase();
    internet
      .serve('acme.zendesk.com', (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/oauth/tokens')
          return Response.json({ access_token: 'zd-token', token_type: 'bearer', expires_in: 7200 });
        if (req.headers.get('authorization') !== 'Bearer zd-token')
          return new Response('{}', { status: 401 });
        return Response.json({ results: [], count: 0, next_page: null });
      })
      .serve('api.pipedrive.com', async (req) =>
        Response.json({ success: true, data: { id: 1, ...((await req.json()) as object) } }),
      );
    hub = await startTestHub({
      seed: false,
      internet,
      connectors: (deps) => createBuiltinRegistry(deps).register(chat),
      env: { TOOL_LIST_TOKEN_BUDGET: '100000' },
    });
    const workspace = (await hub.services.db.query.workspaces.findFirst())!;
    const user = (await hub.services.db.query.users.findFirst())!;
    workspaceId = workspace.id;
    principal = { kind: 'api_token', userId: user.id, workspaceId, scopes: ['mcp'] };
  });

  beforeEach(() => {
    internet.clear();
    sent.length = 0;
  });

  afterAll(async () => {
    await hub?.close();
  });

  it('stamps new accounts with the service’s current version', async () => {
    const row = await hub.services.accounts.create(workspaceId, {
      connectorId: 'pipedrive',
      name: 'fresh',
      label: 'Fresh',
      credentials: { apiToken: 'e'.repeat(40) },
    });
    expect(row.schemaVersion).toBe(2);
    expect(
      (await hub.services.accounts.create(workspaceId, { connectorId: 'chat', name: 'c', label: 'C' }))
        .schemaVersion,
    ).toBe(2);
  });

  it('asks an old Zendesk account (API token) to sign in again, for the AI and in the panel', async () => {
    const row = await hub.services.accounts.create(workspaceId, {
      connectorId: 'zendesk',
      name: 'support',
      label: 'Support',
      config: { subdomain: 'acme' },
      credentials: { clientId: 'placeholder', clientSecret: 'placeholder-secret' },
    });
    await age(row.id, { subdomain: 'acme', email: 'agent@acme.com' }, { apiToken: 'a'.repeat(40) });

    const result = await call('zendesk_search_tickets', { query: 'refund' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Zendesk no longer accepts API tokens');
    expect(text(result)).toContain('do not retry this account until it is signed in again');
    // Nothing was sent to Zendesk with the old token.
    expect(internet.requestsTo('acme.zendesk.com')).toEqual([]);
    const marked = await reload(row.id);
    expect(marked).toMatchObject({ status: 'needs_reauth', schemaVersion: null });
    expect(marked.statusMessage).toContain('OAuth client');

    // The AI sees it before calling, too.
    const listed = resultJson(await call('manyplug_list_accounts', {}));
    expect(JSON.stringify(listed)).toContain('needs_reauth');

    // The user enters an OAuth client: the account works again and is saved in the new shape.
    await hub.services.accounts.update(workspaceId, row.id, {
      credentials: { clientId: 'manyplug', clientSecret: 's'.repeat(32) },
    });
    const fixed = await reload(row.id);
    expect(fixed).toMatchObject({ status: 'active', schemaVersion: 2, config: { subdomain: 'acme' } });
    expect(await credentialsOf(row.id)).toEqual({ clientId: 'manyplug', clientSecret: 's'.repeat(32) });
    const again = await call('zendesk_search_tickets', { query: 'refund' });
    expect(again.isError, text(again)).toBeFalsy();
  });

  it('carries an old Pipedrive account and its v1 call arguments over', async () => {
    const row = await hub.services.accounts.create(workspaceId, {
      connectorId: 'pipedrive',
      name: 'crm',
      label: 'CRM',
      credentials: { apiToken: 'f'.repeat(40) },
    });
    await age(row.id, {}, { apiToken: 'f'.repeat(40) });

    const result = await call('pipedrive_create_person', {
      account: 'crm',
      name: 'Ann Lee',
      email: 'ann@acme.com',
      phone: '+44 20 7946 0000',
    });
    expect(result.isError, text(result)).toBeFalsy();
    const [sentPerson] = internet.requestsTo('api.pipedrive.com', '/api/v2/persons');
    expect(JSON.parse(sentPerson!.body)).toMatchObject({
      name: 'Ann Lee',
      emails: [{ value: 'ann@acme.com' }],
      phones: [{ value: '+44 20 7946 0000' }],
    });
    // Read once, saved in the current shape (same credentials, version recorded).
    expect(await reload(row.id)).toMatchObject({ schemaVersion: 2, status: 'active' });
    expect(await credentialsOf(row.id)).toEqual({ apiToken: 'f'.repeat(40) });
  });

  describe('a renamed action', () => {
    let accountId: string;

    beforeAll(async () => {
      accountId = (await hub.services.accounts.list(workspaceId)).find((a) => a.connectorId === 'chat')!.id;
    });

    it('answers to its old tool name and old arguments', async () => {
      const result = await call('chat_post', { to: 'c1', text: 'hi' });
      expect(result.isError, text(result)).toBeFalsy();
      expect(sent).toEqual([{ chat: 'c1', text: 'hi' }]);
    });

    it('stays switched off when it was switched off under the old name', async () => {
      await hub.services.db
        .update(accounts)
        .set({ settings: { disabledActions: ['post'] } })
        .where(eq(accounts.id, accountId));
      const names = (await hub.services.hub.getCatalog(principal)).tools.map((t) => t.name);
      expect(names).toContain('chat_read');
      expect(names).not.toContain('chat_send');
      // Turning it back on works, though the saved name is the old one.
      const row = await hub.services.admin.updateAccount(workspaceId, accountId, { enableTools: ['send'] });
      expect(row.settings.disabledActions).toEqual([]);
      expect((await hub.services.hub.getCatalog(principal)).tools.map((t) => t.name)).toContain('chat_send');
    });

    it('runs a call held back under the old name', async () => {
      const result = await hub.services.hub.runApproved(
        principal,
        { toolName: 'chat_post', connectorId: 'chat', action: 'post', accountId, decidedVia: 'web' },
        { to: 'c2', text: 'approved' },
      );
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      expect(sent).toEqual([{ chat: 'c2', text: 'approved' }]);
    });

    it('lets a trigger saved with the old tool name use it, within its saved limits', async () => {
      const trigger: Principal = {
        ...principal,
        kind: 'automation',
        credentialId: 'trg_old',
        automation: {
          triggerId: 'trg_old',
          eventId: 'evt_1',
          tools: ['chat_post'],
          confirmRisky: false,
          allow: { chat_post: { chat: ['c1'] } },
        },
      };
      const ok = await call('chat_send', { chat: 'c1', text: 'from trigger' }, trigger);
      expect(ok.isError, text(ok)).toBeFalsy();
      const outside = await call('chat_send', { chat: 'c9', text: 'elsewhere' }, trigger);
      expect(outside.isError).toBe(true);
      expect(text(outside)).toContain('only with chat: c1');
      expect(sent).toEqual([{ chat: 'c1', text: 'from trigger' }]);
    });

    it('finds a standing approval saved under the old name', async () => {
      await hub.services.db.insert(standingApprovals).values({
        id: newId('apr'),
        workspaceId,
        userId: principal.userId,
        holder: `user:${principal.userId}`,
        connectorId: 'chat',
        accountId,
        actions: ['post'],
        scope: 'chat:c1',
        grantedBy: 'chat_start',
        maxUses: 5,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      const target = { connectorId: 'chat', accountId, scope: 'chat:c1' };
      expect(await hub.services.approvals.find(principal, { ...target, actions: ['send'] })).toBeUndefined();
      expect(
        await hub.services.approvals.find(principal, { ...target, actions: ['send', 'post'] }),
      ).toBeDefined();
    });
  });

  // Last: signing in to the panel gives the owner a vault, which seals accounts created after it.
  it('shows an old account that needs a new sign-in in the panel, with the reason', async () => {
    const row = await hub.services.accounts.create(workspaceId, {
      connectorId: 'zendesk',
      name: 'helpdesk',
      label: 'Helpdesk',
      config: { subdomain: 'acme' },
      credentials: { clientId: 'placeholder', clientSecret: 'placeholder-secret' },
    });
    await age(row.id, { subdomain: 'acme', email: 'agent@acme.com' }, { apiToken: 'b'.repeat(40) });
    await hub.services.accounts.test(workspaceId, row.id, hub.services.logger);
    expect(await reload(row.id)).toMatchObject({ status: 'needs_reauth' });
    const browser = new TestBrowser(hub.baseUrl);
    await browser.login();
    const page = await (await browser.request(`/app/accounts/${row.id}`)).text();
    expect(page).toContain('Аккаунту нужен новый вход.');
    expect(page).toContain('Zendesk no longer accepts API tokens');
  });
});
