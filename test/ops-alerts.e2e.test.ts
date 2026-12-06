import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NoticeDelivery, OwnerNotice, OwnerNotifier } from '../src/core/owner-notices.js';
import {
  errorGroups,
  messengerAccounts,
  messengerChats,
  messengerOutbox,
  statusIncidents,
  users,
} from '../src/db/schema.js';
import { newId } from '../src/lib/ids.js';
import { createLogger } from '../src/logger.js';
import { messengerSessionsCheck, outboxCheck } from '../src/messaging/health.js';
import { opsAlertLines } from '../src/notices/ops-alert-text.js';
import { OpsAlerts } from '../src/ops/alerts.js';
import { HealthRegistry } from '../src/ops/checks.js';
import { StatusService } from '../src/ops/status.js';
import { renderNotice } from '../src/security/owner-notifier.js';
import { translator } from '../src/web/i18n.js';
import { registryWithFakeChat } from './fake-messenger.js';
import { resetDatabase, startTestHub, type TestHub } from './helpers.js';

const logger = createLogger({ level: 'silent' });
const MINUTE = 60_000;

/** Records what each admin was sent; `answer` decides how the channel behaves. */
function fakeNotifier(answer: () => NoticeDelivery = () => 'sent') {
  const sent: { userId: string; notice: Extract<OwnerNotice, { kind: 'ops_alert' }> }[] = [];
  let reachable = true;
  const notifier: OwnerNotifier & { sent: typeof sent; setReachable(v: boolean): void } = {
    sent,
    setReachable: (v) => {
      reachable = v;
    },
    async notify(userId, notice) {
      const result = answer();
      if (result === 'sent' && notice.kind === 'ops_alert') sent.push({ userId, notice });
      return result;
    },
    reachable: async () => reachable,
  };
  return notifier;
}

describe('alerts to the hub admins', () => {
  let hub: TestHub;
  let now: number;
  let adminId: string;

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({ connectors: registryWithFakeChat });
  });
  afterAll(async () => {
    await hub.close();
  });
  beforeEach(async () => {
    const db = hub.services.db;
    await db.delete(statusIncidents);
    await db.delete(errorGroups);
    now = Date.now();
    const [admin] = await db.select().from(users).where(eq(users.role, 'admin'));
    adminId = admin!.id;
  });

  const alerts = (notifier: OwnerNotifier) =>
    new OpsAlerts({
      db: hub.services.db,
      notifier,
      systemUrl: 'https://hub.test/admin/system',
      logger,
      now: () => now,
    });
  const incident = (values: Partial<typeof statusIncidents.$inferInsert>) =>
    hub.services.db.insert(statusIncidents).values({
      id: newId('inc'),
      component: 'messaging',
      status: 'down',
      startedAt: new Date(now - 5 * MINUTE),
      ...values,
    });

  it('reports a lasting problem once, then its end, and skips blips', async () => {
    const notifier = fakeNotifier();
    const ops = alerts(notifier);
    await incident({ id: 'inc_long', detail: 'messenger_sessions: gateway is not running 1 of 1 sessions' });
    // Over before it was worth a message: stays on the status page only.
    await incident({
      component: 'web',
      status: 'degraded',
      startedAt: new Date(now - 2 * MINUTE),
      endedAt: new Date(now - MINUTE),
    });
    // Too fresh yet.
    await incident({ component: 'jobs', status: 'degraded', startedAt: new Date(now - MINUTE) });

    expect(await ops.run()).toEqual({ items: 1, delivered: true });
    expect(notifier.sent).toHaveLength(1);
    expect(notifier.sent[0]!.userId).toBe(adminId);
    expect(notifier.sent[0]!.notice.items).toEqual([
      {
        type: 'problem',
        component: 'messaging',
        status: 'down',
        detail: 'messenger_sessions: gateway is not running 1 of 1 sessions',
        minutes: 5,
      },
    ]);

    // A retry, a restart or another instance does not repeat it.
    expect(await ops.run()).toEqual({ items: 0, delivered: false });

    now += 10 * MINUTE;
    await hub.services.db
      .update(statusIncidents)
      .set({ endedAt: new Date(now - MINUTE) })
      .where(eq(statusIncidents.id, 'inc_long'));
    await ops.run();
    expect(notifier.sent.map((s) => s.notice.items.map((i) => i.type))).toEqual([
      ['problem'],
      // The fresh jobs incident has lasted long enough by now.
      ['problem', 'recovered'],
    ]);
    expect(notifier.sent[1]!.notice.items[1]).toEqual({
      type: 'recovered',
      component: 'messaging',
      minutes: 14,
    });
    expect(await ops.run()).toEqual({ items: 0, delivered: false });
  });

  it('goes from a failing check to the admin and back, through the status samples', async () => {
    const notifier = fakeNotifier();
    now = Math.floor(now / MINUTE) * MINUTE;
    let gateway: 'ok' | 'down' = 'down';
    const health = new HealthRegistry().register({
      name: 'messenger_sessions',
      critical: false,
      components: ['messaging'],
      run: async () =>
        gateway === 'ok'
          ? { status: 'ok' }
          : { status: 'down', detail: 'gateway is not running 1 of 1 sessions' },
    });
    const status = new StatusService({ db: hub.services.db, health, now: () => now });
    const ops = alerts(notifier);
    for (let minute = 0; minute < 4; minute++) {
      await status.sample();
      await ops.run();
      if (minute < 3) expect(notifier.sent).toHaveLength(0);
      now += MINUTE;
    }
    expect(notifier.sent.map((s) => s.notice.items)).toEqual([
      [expect.objectContaining({ type: 'problem', component: 'messaging', status: 'down', minutes: 3 })],
    ]);
    gateway = 'ok';
    await status.sample();
    await ops.run();
    expect(notifier.sent[1]!.notice.items).toEqual([
      { type: 'recovered', component: 'messaging', minutes: 4 },
    ]);
  });

  it('tells when nothing was running, once it runs again', async () => {
    const notifier = fakeNotifier();
    await incident({
      component: 'all',
      status: 'missing',
      startedAt: new Date(now - 40 * MINUTE),
      endedAt: new Date(now - 20 * MINUTE),
    });
    // A deploy-sized gap is not news.
    await incident({
      id: 'inc_short',
      component: 'all',
      status: 'missing',
      startedAt: new Date(now - 10 * MINUTE),
      endedAt: new Date(now - 8 * MINUTE),
    });
    await alerts(notifier).run();
    expect(notifier.sent[0]!.notice.items).toEqual([
      { type: 'not_running', from: new Date(now - 40 * MINUTE), minutes: 20 },
    ]);
    const [short] = await hub.services.db
      .select()
      .from(statusIncidents)
      .where(eq(statusIncidents.id, 'inc_short'));
    expect(short!.alertedAt).not.toBeNull();
  });

  it('reports new errors, and an error that comes back after it was marked fixed', async () => {
    const notifier = fakeNotifier();
    const ops = alerts(notifier);
    hub.services.ops.errors.capture(new Error('outbox claim failed for token=abc123secretsecretsecret'), {
      source: 'job',
      context: { job: 'x' },
    });
    await hub.services.ops.errorStore.flush();
    await ops.run();
    const item = notifier.sent[0]!.notice.items[0]!;
    expect(item).toMatchObject({ type: 'errors', count: 1 });
    expect(JSON.stringify(item)).not.toContain('abc123secret');

    await ops.run();
    expect(notifier.sent).toHaveLength(1);

    // Marked fixed, then it happens again: a regression is news.
    const [group] = await hub.services.ops.errorStore.list();
    await hub.services.ops.errorStore.setResolved(group!.id, true);
    hub.services.ops.errors.capture(new Error('outbox claim failed for token=abc123secretsecretsecret'), {
      source: 'job',
      context: { job: 'x' },
    });
    await hub.services.ops.errorStore.flush();
    await ops.run();
    expect(notifier.sent).toHaveLength(2);
    // A repeat of an open (already told) error is not.
    hub.services.ops.errors.capture(new Error('outbox claim failed for token=abc123secretsecretsecret'), {
      source: 'job',
      context: { job: 'x' },
    });
    await hub.services.ops.errorStore.flush();
    await ops.run();
    expect(notifier.sent).toHaveLength(2);
  });

  it('keeps everything for the next pass while the channel fails', async () => {
    let answer: NoticeDelivery = 'failed';
    const notifier = fakeNotifier(() => answer);
    const ops = alerts(notifier);
    await incident({});
    expect(await ops.run()).toEqual({ items: 1, delivered: false });
    answer = 'sent';
    expect(await ops.run()).toEqual({ items: 1, delivered: true });
    expect(notifier.sent).toHaveLength(1);
  });

  it('says when no admin can receive alerts', async () => {
    const notifier = fakeNotifier(() => 'no_channel');
    const ops = alerts(notifier);
    expect(await ops.check().run(AbortSignal.timeout(1000))).toMatchObject({ status: 'ok' });
    notifier.setReachable(false);
    expect(await ops.check().run(AbortSignal.timeout(1000))).toMatchObject({
      status: 'degraded',
      detail: expect.stringContaining('link Telegram'),
    });
    // Nobody to tell: settled anyway, so it does not pile up (the check above is the signal).
    await incident({});
    expect(await ops.run()).toEqual({ items: 1, delivered: false });
    expect(await ops.run()).toEqual({ items: 0, delivered: false });
  });

  it('reaches the admin through the real channels: Telegram text and email in their language', async () => {
    const notice: Extract<OwnerNotice, { kind: 'ops_alert' }> = {
      kind: 'ops_alert',
      url: 'https://hub.test/admin/system',
      items: [
        {
          type: 'problem',
          component: 'messaging',
          status: 'down',
          detail: 'outbox: 2 messages not sent for 31 min',
          minutes: 31,
        },
        { type: 'recovered', component: 'web', minutes: 4 },
        { type: 'not_running', from: new Date('2026-12-06T03:10:00Z'), minutes: 12 },
        { type: 'errors', count: 2, examples: [{ source: 'job', message: 'boom <b>' }] },
      ],
    };
    const ru = opsAlertLines(translator('ru'), notice).join('\n');
    expect(ru).toContain('Мессенджеры: сбой уже 31 мин');
    expect(ru).toContain('2026-12-06 03:10 UTC');
    const html = renderNotice(translator('en'), notice);
    expect(html).toContain('Messengers: outage for 31 min');
    expect(html).toContain('Website and dashboard: works again after 4 min');
    // Error text is third-party-ish: escaped in Telegram HTML.
    expect(html).toContain('boom &lt;b&gt;');
    expect(html).toContain('href="https://hub.test/admin/system"');
  });

  it('runs as a job of the hub, wired to the owner-notice channels', async () => {
    expect(hub.services.ops.health.names).toEqual(
      expect.arrayContaining(['alerts', 'messenger_sessions', 'outbox']),
    );
  });
});

describe('messenger health checks', () => {
  let hub: TestHub;
  let workspaceId: string;

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({ connectors: registryWithFakeChat, seed: false });
    workspaceId = (await hub.services.db.query.workspaces.findFirst())!.id;
  });
  afterAll(async () => {
    await hub.close();
  });
  beforeEach(async () => {
    await hub.services.db.delete(messengerAccounts);
  });

  let accountNo = 0;
  const account = async () =>
    hub.services.accounts.create(workspaceId, {
      connectorId: 'fakechat',
      name: `chat${++accountNo}`,
      label: 'Chat',
      config: {},
      credentials: {},
    });
  const session = async (values: Partial<typeof messengerAccounts.$inferInsert>) => {
    const { id } = await account();
    await hub.services.db.insert(messengerAccounts).values({ accountId: id, ...values });
    return id;
  };
  const ago = (ms: number) => new Date(Date.now() - ms);
  const ahead = (ms: number) => new Date(Date.now() + ms);
  const sessions = () => messengerSessionsCheck(hub.services.db).run(AbortSignal.timeout(2000));

  it('is fine with no sessions and with sessions the user has to fix', async () => {
    expect(await sessions()).toMatchObject({ status: 'ok' });
    await session({ state: 'needs_login' });
    await session({ state: 'stopped', problem: 'banned', updatedAt: ago(60 * MINUTE) });
    await session({ state: 'backoff', problem: 'logged_out', updatedAt: ago(60 * MINUTE) });
    expect(await sessions()).toMatchObject({ status: 'ok', detail: 'no sessions' });
  });

  it('is down when no gateway holds the sessions, and degraded when some are left', async () => {
    const live = {
      state: 'online' as const,
      leaseOwner: 'gw',
      leaseExpiresAt: ahead(30_000),
      fencingToken: 1,
    };
    await session(live);
    // A session waiting for its own next attempt is not abandoned.
    await session({ state: 'backoff', problem: 'network', nextAttemptAt: ahead(MINUTE), fencingToken: 1 });
    expect(await sessions()).toMatchObject({ status: 'ok', detail: '1 of 2 online' });

    // A crashed gateway: "online" stays behind, the lease ran out minutes ago.
    await session({
      state: 'online',
      leaseOwner: 'gw-dead',
      leaseExpiresAt: ago(5 * MINUTE),
      updatedAt: ago(5 * MINUTE),
      fencingToken: 3,
    });
    expect(await sessions()).toMatchObject({
      status: 'degraded',
      detail: 'gateway is not running 1 of 3 sessions',
    });

    await hub.services.db.delete(messengerAccounts);
    await session({
      state: 'online',
      leaseExpiresAt: ago(4 * MINUTE),
      updatedAt: ago(4 * MINUTE),
      fencingToken: 2,
    });
    // Freshly dropped: the gateway gets its grace to pick it up again.
    await session({ state: 'online', leaseExpiresAt: ago(10_000), updatedAt: ago(10_000), fencingToken: 2 });
    expect(await sessions()).toMatchObject({ status: 'degraded' });
    await hub.services.db.delete(messengerAccounts);
    await session({
      state: 'online',
      leaseExpiresAt: ago(4 * MINUTE),
      updatedAt: ago(4 * MINUTE),
      fencingToken: 2,
    });
    expect(await sessions()).toMatchObject({
      status: 'down',
      detail: 'gateway is not running 1 of 1 sessions',
    });
  });

  it('is degraded when many sessions fail at once', async () => {
    for (let i = 0; i < 3; i++)
      await session({ state: 'backoff', problem: 'network', nextAttemptAt: ahead(MINUTE), fencingToken: 1 });
    await session({ state: 'online', leaseExpiresAt: ahead(30_000), fencingToken: 1 });
    expect(await sessions()).toMatchObject({ status: 'degraded', detail: '3 of 4 sessions reconnecting' });
  });

  it('watches the outbox for messages that could be sent but are not', async () => {
    const db = hub.services.db;
    const outbox = () => outboxCheck(db).run(AbortSignal.timeout(2000));
    const queue = async (accountId: string, notBefore: Date) => {
      const chatId = `chat_${randomUUID()}`;
      await db.insert(messengerChats).values({
        id: chatId,
        accountId,
        externalKey: `k_${randomUUID()}`,
        infoEncrypted: 'x',
        kind: 'direct',
      });
      await db.insert(messengerOutbox).values({
        id: newId('out'),
        accountId,
        chatId,
        kind: 'message',
        payloadEncrypted: 'x',
        contentKey: `c_${randomUUID()}`,
        notBefore,
      });
    };
    expect(await outbox()).toMatchObject({ status: 'ok' });

    // Waits on purpose: the session is offline, or sending is paused.
    const offline = await session({ state: 'backoff', problem: 'network', fencingToken: 2 });
    await queue(offline, ago(60 * MINUTE));
    const paused = await session({
      state: 'online',
      leaseExpiresAt: ahead(30_000),
      fencingToken: 1,
      sendPausedUntil: ahead(60 * MINUTE),
    });
    await queue(paused, ago(60 * MINUTE));
    // Pacing holds it a little: not late yet.
    const direct = (await account()).id;
    await queue(direct, ago(2 * MINUTE));
    expect(await outbox()).toMatchObject({ status: 'ok' });

    // A bot account (direct API, never holds a lease) whose message is 12 minutes overdue.
    await queue(direct, ago(12 * MINUTE));
    expect(await outbox()).toMatchObject({ status: 'degraded', detail: '1 message not sent for 12 min' });
    // A live session that does not drain for half an hour: sending is down.
    const online = await session({ state: 'online', leaseExpiresAt: ahead(30_000), fencingToken: 1 });
    await queue(online, ago(31 * MINUTE));
    expect(await outbox()).toMatchObject({ status: 'down', detail: '2 messages not sent for 31 min' });
  });

  it('puts a broken gateway on the status page as Messengers', async () => {
    await session({
      state: 'online',
      leaseExpiresAt: ago(5 * MINUTE),
      updatedAt: ago(5 * MINUTE),
      fencingToken: 2,
    });
    const health = new HealthRegistry().register(messengerSessionsCheck(hub.services.db));
    const status = new StatusService({ db: hub.services.db, health });
    expect(await status.sample()).toEqual({ messaging: 'down' });
    const page = await status.page();
    expect(page.components.find((c) => c.id === 'messaging')).toMatchObject({ status: 'down' });
    // Internal details stay internal: only `connections` names anything publicly.
    expect(page.components.find((c) => c.id === 'messaging')?.note).toBeUndefined();
  });
});
