import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountRow } from '../src/core/accounts.js';
import type { OwnerNotice } from '../src/core/owner-notices.js';
import type { Principal } from '../src/core/principal.js';
import { triggerEvents, triggers as triggerTable } from '../src/db/schema.js';
import type { TriggerItem } from '../src/triggers/spec.js';
import type { Trigger, TriggerEvent } from '../src/triggers/store.js';
import { FakeInternet } from './e2e/fake-internet.js';
import { registryWithFakeChat } from './fake-messenger.js';
import { resetDatabase, startTestHub, type TestHub } from './helpers.js';

/**
 * Triggers when many matches arrive at once (several mailboxes read together, several processes):
 * the daily limit, an AI key's limit and the loop guard hold exactly, the owner hears about each
 * once, a busy AI provider is asked again without repeating anything, and a revoked key is told
 * once a day with a clear error on every run.
 */
describe('triggers under load', () => {
  let hub: TestHub;
  let internet: FakeInternet;
  let workspaceId: string;
  let account: AccountRow;
  let session: Principal;
  let seq = 0;
  const notices: OwnerNotice[] = [];

  const engine = () => hub.services.triggers.engine;
  const store = () => hub.services.triggers.store;
  const create = (input: Record<string, unknown>) =>
    hub.services.triggers.service.create(session, { name: `T${++seq}`, when: 'message', ...input } as never);
  const item = (chat = `chat-${++seq}`): TriggerItem => ({
    source: 'message',
    service: 'fakechat',
    account: 'main',
    id: `m${++seq}`,
    chat,
    chatTitle: chat,
    from: chat,
    text: 'Hello there',
    at: new Date().toISOString(),
  });
  /** Matches handed to a trigger all at once, as parallel reads do. */
  const burst = async (triggerId: string, items: TriggerItem[]) => {
    const trigger = (await store().get(workspaceId, triggerId)) as Trigger;
    // The engine's own step after a read (private): what a scan does with each match.
    const inner = engine() as unknown as {
      handle(t: Trigger, a: AccountRow, i: TriggerItem): Promise<string | undefined>;
    };
    await Promise.all(items.map((i) => inner.handle(trigger, account, i)));
  };
  const events = (triggerId: string) => store().events(workspaceId, { triggerId, limit: 100 });
  const counted = (list: TriggerEvent[]) => list.filter((e) => e.status !== 'skipped');
  const skipped = (list: TriggerEvent[], why: string) =>
    list.filter((e) => e.status === 'skipped' && e.result.skipped === why);
  /** Runs started in place (no job queue in tests): wait until none is left running. */
  const settle = async (triggerId: string) => {
    for (let i = 0; i < 100; i++) {
      if (!(await events(triggerId)).some((e) => e.status === 'running')) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  beforeAll(async () => {
    await resetDatabase();
    internet = new FakeInternet();
    hub = await startTestHub({ connectors: (deps) => registryWithFakeChat(deps), internet, seed: false });
    workspaceId = (await hub.services.db.query.workspaces.findFirst())!.id;
    const userId = (await hub.services.db.query.users.findFirst())!.id;
    session = { kind: 'session', userId, workspaceId, scopes: [] };
    account = await hub.services.accounts.create(workspaceId, {
      connectorId: 'fakechat',
      name: 'main',
      label: 'Main',
      credentials: {},
    });
    const notifier = (engine() as unknown as { deps: { notifier: { notify: (...a: never[]) => unknown } } })
      .deps.notifier;
    vi.spyOn(notifier, 'notify').mockImplementation((async (_user: string, notice: OwnerNotice) => {
      notices.push(notice);
      return 'sent';
    }) as never);
  });

  beforeEach(async () => {
    notices.length = 0;
    await hub.services.db.delete(triggerEvents);
    await hub.services.db.delete(triggerTable);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await hub?.close();
  });

  it('holds the daily limit exactly when matches arrive together, and tells the owner once', async () => {
    const trigger = await create({ do: 'check', dailyLimit: 3 });
    await burst(
      trigger.id,
      Array.from({ length: 12 }, () => item()),
    );
    const list = await events(trigger.id);
    expect(list).toHaveLength(12);
    expect(counted(list)).toHaveLength(3);
    expect(skipped(list, 'limit')).toHaveLength(9);
    expect(notices.filter((n) => n.kind === 'trigger_paused')).toHaveLength(1);
  });

  it('lets a loop run only so many times, however fast it comes back', async () => {
    const trigger = await create({ do: 'notify', dailyLimit: null });
    await burst(
      trigger.id,
      Array.from({ length: 10 }, () => item('chat-loop')),
    );
    const list = await events(trigger.id);
    expect(counted(list)).toHaveLength(5);
    expect(skipped(list, 'loop')).toHaveLength(5);
  });

  it('holds an AI key’s limit across triggers that share it, with one notice', async () => {
    internet.serve('api.openai.com', () =>
      Response.json({ choices: [{ message: { role: 'assistant', content: 'Fine.' } }] }),
    );
    const key = await hub.services.triggers.keys.create(workspaceId, {
      provider: 'openai',
      key: 'sk-burst-0123456789abcdef',
      dailyRuns: 4,
    });
    try {
      const one = await create({ do: 'ai', instructions: 'Say hi', notify: false, dailyLimit: null });
      const two = await create({ do: 'ai', instructions: 'Say hi', notify: false, dailyLimit: null });
      await Promise.all([
        burst(
          one.id,
          Array.from({ length: 8 }, () => item()),
        ),
        burst(
          two.id,
          Array.from({ length: 8 }, () => item()),
        ),
      ]);
      await settle(one.id);
      await settle(two.id);
      const all = [...(await events(one.id)), ...(await events(two.id))];
      expect(counted(all)).toHaveLength(4);
      expect(skipped(all, 'ai_limit')).toHaveLength(12);
      expect((await hub.services.triggers.keys.get(workspaceId, key.id)).runsToday).toBe(4);
      expect(notices.filter((n) => n.kind === 'trigger_paused')).toEqual([
        expect.objectContaining({ reason: 'ai_limit', limit: 4 }),
      ]);
    } finally {
      await hub.services.triggers.keys.delete(workspaceId, key.id);
    }
  });

  it('asks a busy provider again without repeating the run', async () => {
    let calls = 0;
    internet.serve('api.openai.com', () => {
      calls++;
      if (calls === 1)
        return Response.json(
          { error: { message: 'Rate limit reached' } },
          { status: 429, headers: { 'retry-after': '0' } },
        );
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'Got it.' } }] });
    });
    const key = await hub.services.triggers.keys.create(workspaceId, {
      provider: 'openai',
      key: 'sk-busy-0123456789abcdef',
      dailyRuns: null,
    });
    try {
      const trigger = await create({ do: 'ai', instructions: 'Say hi', notify: false, dailyLimit: null });
      await burst(trigger.id, [item()]);
      await settle(trigger.id);
      const [event] = await events(trigger.id);
      expect(event).toMatchObject({ status: 'done', result: { summary: 'Got it.' } });
      expect(calls).toBe(2);
      expect((await hub.services.triggers.keys.get(workspaceId, key.id)).lastError).toBeNull();
    } finally {
      await hub.services.triggers.keys.delete(workspaceId, key.id);
    }
  });

  it('says clearly that a revoked key was refused, tells the owner once a day, and clears it when it works', async () => {
    let revoked = true;
    let calls = 0;
    internet.serve('api.openai.com', () => {
      calls++;
      return revoked
        ? Response.json({ error: { message: 'Incorrect API key provided' } }, { status: 401 })
        : Response.json({ choices: [{ message: { role: 'assistant', content: 'Back.' } }] });
    });
    const key = await hub.services.triggers.keys.create(workspaceId, {
      provider: 'openai',
      key: 'sk-revoked-0123456789abcdef',
      dailyRuns: null,
    });
    try {
      const trigger = await create({ do: 'ai', instructions: 'Say hi', notify: false, dailyLimit: null });
      await burst(
        trigger.id,
        Array.from({ length: 4 }, () => item()),
      );
      await settle(trigger.id);
      const list = await events(trigger.id);
      expect(list.map((e) => e.status)).toEqual(['failed', 'failed', 'failed', 'failed']);
      expect(list[0]!.result.error).toBe(
        'OpenAI rejected the key (401): Incorrect API key provided. Add a working key on the AI page.',
      );
      // A refused key is not a busy provider: asked once per run, not again.
      expect(calls).toBe(4);
      expect(notices).toEqual([
        expect.objectContaining({
          kind: 'ai_key_rejected',
          provider: 'OpenAI',
          trigger: trigger.name,
          url: expect.stringMatching(/\/app\/ai$/),
        }),
      ]);
      expect(await hub.services.triggers.keys.get(workspaceId, key.id)).toMatchObject({ rejected: true });

      revoked = false;
      await burst(trigger.id, [item()]);
      await settle(trigger.id);
      expect(await hub.services.triggers.keys.get(workspaceId, key.id)).toMatchObject({
        rejected: false,
        lastError: null,
      });
      expect(notices).toHaveLength(1);
    } finally {
      await hub.services.triggers.keys.delete(workspaceId, key.id);
    }
  });
});
