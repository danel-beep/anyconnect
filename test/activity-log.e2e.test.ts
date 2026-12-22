import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConnectorRegistry } from '../src/connectors/registry.js';
import { defineConnector } from '../src/connectors/sdk.js';
import type { Principal } from '../src/core/principal.js';
import { pendingCalls, toolCalls } from '../src/db/schema.js';
import { resetDatabase, startTestHub, type TestHub } from './helpers.js';

let sent = 0;
const mail = defineConnector({
  id: 'postbox',
  name: 'Postbox',
  description: 'A test mailbox',
  version: '1.0.0',
  actions: (action) => [
    action({
      name: 'purge',
      description: 'Deletes every email',
      input: z.object({ folder: z.string() }),
      hints: { destructive: true },
      run: () => {
        sent++;
        return { purged: true };
      },
    }),
    action({
      name: 'fail',
      description: 'Fails with a token in the message',
      input: z.object({ to: z.string() }),
      hints: { readOnly: true },
      run: () => {
        throw new Error('upstream said: Authorization: Bearer sk_live_abcdefghijklmnop for a@b.example');
      },
    }),
  ],
});

/**
 * The activity log has one entry per thing that happened to an AI action: held back, then
 * declined, cancelled, expired or run (once, as "confirmed"). Asking about a held-back call again
 * adds nothing. Entries name the person, the app and the account, never the arguments.
 */
describe('activity log of AI actions', () => {
  let hub: TestHub;
  let principal: Principal;
  let accountId: string;

  const call = async (tool: string, args: Record<string, unknown>) => {
    const catalog = await hub.services.hub.getCatalog(principal);
    return hub.services.hub.callTool(principal, catalog, tool, { account: 'work', ...args });
  };
  const log = () => hub.services.db.select().from(toolCalls).orderBy(asc(toolCalls.id));
  const pending = async () => (await hub.services.db.select().from(pendingCalls))[0]!;
  /** `onSettled` writes its entry without holding up the decision. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({
      connectors: new ConnectorRegistry().register(mail),
      env: { CONFIRMATION_WAIT_SECONDS: '0' },
      seed: false,
    });
    const s = hub.services;
    const workspaceId = (await s.db.query.workspaces.findFirst())!.id;
    const userId = (await s.db.query.users.findFirst())!.id;
    accountId = (
      await s.accounts.create(workspaceId, { connectorId: 'postbox', name: 'work', label: 'Work' })
    ).id;
    const aiClientId = (await s.aiClients.createUnique(workspaceId, 'Claude', 'oauth')).id;
    principal = {
      kind: 'oauth',
      userId,
      workspaceId,
      scopes: ['mcp'],
      clientId: 'client_test',
      credentialId: 'grant_test',
      aiClientId,
      aiSubject: 'subject_hash',
    };
  });

  beforeEach(async () => {
    sent = 0;
    await hub.services.db.delete(pendingCalls);
    await hub.services.db.delete(toolCalls);
  });

  afterAll(async () => {
    await hub?.close();
  });

  it('logs a call approved on the web once as held back and once as run, however often the AI asks', async () => {
    await call('postbox_purge', { folder: 'spam' });
    await call('postbox_purge', { folder: 'spam' }); // the AI asks how it stands
    const row = await pending();
    await hub.services.confirmations.decide(row.id, 'approve', 'web');
    await hub.services.pendingRunner.tick();
    await call('postbox_purge', { folder: 'spam' }); // and fetches the result
    expect(sent).toBe(1);
    const rows = await log();
    expect(rows.map((r) => [r.outcome, r.status])).toEqual([
      ['awaiting_confirmation', 'ok'],
      ['confirmed', 'ok'],
    ]);
    // Who, through what and on which account: the run keeps the caller of the request.
    for (const r of rows) {
      expect(r).toMatchObject({
        userId: principal.userId,
        principalId: 'grant_test',
        clientId: 'client_test',
        aiSubject: 'subject_hash',
        accountId,
        toolName: 'postbox_purge',
      });
    }
  });

  it('logs a refusal on the web once, even when the AI never asks again', async () => {
    await call('postbox_purge', { folder: 'inbox' });
    await hub.services.confirmations.decide((await pending()).id, 'deny', 'web');
    await settle();
    let rows = await log();
    expect(rows.map((r) => [r.outcome, r.status])).toEqual([
      ['awaiting_confirmation', 'ok'],
      ['declined', 'error'],
    ]);
    expect(rows[1]).toMatchObject({ userId: principal.userId, accountId, risk: 'dangerous' });
    // The AI hears about it, which adds nothing.
    await call('postbox_purge', { folder: 'inbox' });
    rows = await log();
    expect(rows).toHaveLength(2);
    expect(sent).toBe(0);
  });

  it('logs a cancelled and an expired call once each', async () => {
    await call('postbox_purge', { folder: 'a' });
    await hub.services.confirmations.decide((await pending()).id, 'cancel', 'web');
    await hub.services.db.delete(pendingCalls);
    await call('postbox_purge', { folder: 'b' });
    await hub.services.db
      .update(pendingCalls)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(pendingCalls.status, 'awaiting_confirmation'));
    await hub.services.pendingCalls.maintain();
    await settle();
    expect((await log()).map((r) => r.outcome)).toEqual([
      'awaiting_confirmation',
      'cancelled',
      'awaiting_confirmation',
      'expired',
    ]);
  });

  it('keeps tokens and addresses out of a failed call’s entry', async () => {
    await call('postbox_fail', { to: 'secret-recipient@example.com' });
    const [row] = await log();
    expect(row!.status).toBe('error');
    expect(row!.errorMessage).not.toContain('sk_live_abcdefghijklmnop');
    expect(JSON.stringify(row)).not.toContain('secret-recipient');
  });
});
