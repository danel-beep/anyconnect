import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { mailSearch } from '../src/connectors/builtin/email/capability.js';
import { createBuiltinRegistry } from '../src/connectors/index.js';
import { ConnectorError, defineConnector, type MailFeedPage } from '../src/connectors/sdk.js';
import type { AccountRow } from '../src/core/accounts.js';
import type { Principal } from '../src/core/principal.js';
import { triggers as triggerTable } from '../src/db/schema.js';
import { MailSource } from '../src/triggers/sources.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from './helpers.js';

/**
 * A mailbox with a change log, like Gmail's history: every delivered message gets the next
 * position; positions below `keptFrom` are gone (Gmail forgets history after about a week). The
 * date search lists newest first a page at a time, as Gmail's does.
 */
interface Mail {
  id: string;
  folder: 'inbox' | 'junk';
  date: string;
  subject: string;
}
const log: Array<{ position: number; mail: Mail }> = [];
const calls: string[] = [];
let keptFrom = 0;
/** What the next feed read throws instead of answering. */
let feedFails: Error | undefined;
/** Runs inside the next search: mail that arrives while the hub searches. */
let duringSearch: (() => void) | undefined;

const head = () => log.at(-1)?.position ?? 100;
const deliver = (id: string, minutesAgo = 0, folder: Mail['folder'] = 'inbox') =>
  log.push({
    position: head() + 1,
    mail: { id, folder, subject: id, date: new Date(Date.now() - minutesAgo * 60_000).toISOString() },
  });

const feedmail = defineConnector({
  id: 'feedmail',
  name: 'FeedMail',
  description: 'A mailbox with a change log',
  version: '1.0.0',
  actions: (action) => [
    action({
      name: 'search',
      description: 'Searches mail, newest first.',
      input: z.object({
        folder: z.string().default('all'),
        since: z.string().optional(),
        until: z.string().optional(),
        limit: z.number().default(20),
      }),
      hints: { readOnly: true },
      capability: mailSearch((input) => ({
        ...(input.folder ? { folder: input.folder } : {}),
        ...(input.since ? { since: input.since } : {}),
        ...(input.until ? { until: input.until } : {}),
        ...(input.limit ? { limit: input.limit } : {}),
      })),
      run: ({ folder, since, until, limit }) => {
        calls.push(`search:${folder}`);
        const found = log
          .map((e) => e.mail)
          .filter((m) => m.folder === folder && (!since || m.date >= since) && (!until || m.date <= until))
          .sort((a, b) => b.date.localeCompare(a.date));
        // Mail that lands after the search took its snapshot.
        const run = duringSearch;
        duringSearch = undefined;
        run?.();
        return {
          messages: found.slice(0, limit).map(({ folder: _f, ...m }) => m),
          ...(found.length > limit ? { nextCursor: 'more' } : {}),
        };
      },
    }),
  ],
  mailFeed: {
    async position() {
      calls.push('position');
      return String(head());
    },
    async changes(_ctx, { position, limit, spam }): Promise<MailFeedPage> {
      calls.push(`changes:${position}`);
      if (feedFails) throw feedFails;
      const from = Number(position);
      if (from < keptFrom) return { expired: true };
      const after = log.filter((e) => e.position > from && (e.mail.folder === 'inbox' || spam));
      const taken = after.slice(0, limit);
      const more = taken.length < after.length;
      return {
        items: taken.map((e) => ({ ...e.mail })),
        position: String(more ? taken.at(-1)!.position : Math.max(head(), from)),
        more,
      };
    },
  },
});

/** A mailbox without a change log: always searched by date. */
const datedmail = defineConnector({
  id: 'datedmail',
  name: 'DatedMail',
  description: 'A mailbox without a change log',
  version: '1.0.0',
  actions: (action) => [
    action({
      name: 'search',
      description: 'Searches mail, newest first.',
      input: z.object({
        folder: z.string().default('all'),
        since: z.string().optional(),
        until: z.string().optional(),
        limit: z.number().default(20),
      }),
      hints: { readOnly: true },
      capability: mailSearch((input) => ({
        ...(input.folder ? { folder: input.folder } : {}),
        ...(input.since ? { since: input.since } : {}),
        ...(input.until ? { until: input.until } : {}),
        ...(input.limit ? { limit: input.limit } : {}),
      })),
      run: ({ folder, since, until, limit }) => {
        calls.push(`dated:${folder}`);
        const found = log
          .map((e) => e.mail)
          .filter((m) => m.folder === folder && (!since || m.date >= since) && (!until || m.date <= until))
          .sort((a, b) => b.date.localeCompare(a.date));
        return {
          messages: found.slice(0, limit).map(({ folder: _f, ...m }) => m),
          ...(found.length > limit ? { nextCursor: 'more' } : {}),
        };
      },
    }),
  ],
});

/**
 * Watching mailboxes for triggers: through the change feed where the connector has one (Gmail's
 * history), by date otherwise; what happens when the feed forgets a position, when a burst comes,
 * when mail is dated in the future, when the sign-in is revoked or the service keeps failing.
 */
describe('mail intake for triggers', () => {
  let hub: TestHub;
  let mail: MailSource;
  let feedAccount: AccountRow;
  let datedAccount: AccountRow;
  let session: Principal;
  let workspaceId: string;
  const signal = () => AbortSignal.timeout(10_000);
  const ids = (items: Array<{ id: string }>) => items.map((i) => i.id);
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const engine = () => hub.services.triggers.engine;
  const fired = async (triggerId: string) =>
    (await hub.services.triggers.service.events(workspaceId, { triggerId })).map((e) => e.item?.id).sort();

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({
      connectors: (deps) => createBuiltinRegistry(deps).register(feedmail).register(datedmail),
      seed: false,
    });
    const s = hub.services;
    const user = (await s.db.query.users.findFirst())!;
    workspaceId = (await s.db.query.workspaces.findFirst())!.id;
    session = { kind: 'session', userId: user.id, workspaceId, scopes: [] };
    feedAccount = await s.accounts.create(workspaceId, {
      connectorId: 'feedmail',
      name: 'work',
      label: 'Work',
      credentials: {},
    });
    datedAccount = await s.accounts.create(workspaceId, {
      connectorId: 'datedmail',
      name: 'home',
      label: 'Home',
      credentials: {},
    });
    mail = new MailSource({ accounts: s.accounts, connectors: s.connectors, logger: s.logger });
  });

  afterAll(async () => {
    await hub?.close();
  });

  beforeEach(async () => {
    log.length = 0;
    calls.length = 0;
    keptFrom = 0;
    feedFails = undefined;
    duringSearch = undefined;
    await hub.services.db.delete(triggerTable);
    await hub.services.accounts.markStatus(feedAccount.id, 'active', null);
    vi.restoreAllMocks();
  });

  it('starts the feed on the first read, from a position taken before the search', async () => {
    deliver('before', 1);
    // Mail that lands while the search runs is past the position: the next feed read has it.
    duringSearch = () => deliver('during');
    const first = await mail.read(feedAccount, `!${minutesAgo(5)}`, signal());
    expect(ids(first.items)).toEqual(['before']);
    expect(calls).toEqual(['position', 'search:inbox']);
    expect(first.cursor).toMatch(/\|101$/);

    calls.length = 0;
    const second = await mail.read(feedAccount, first.cursor, signal());
    expect(ids(second.items)).toEqual(['during']);
    expect(calls).toEqual(['changes:101']);
    expect(second.cursor).toMatch(/\|102$/);

    // Quiet: one feed request, no search, and the cursor stays as it was (nothing to write).
    calls.length = 0;
    const quiet = await mail.read(feedAccount, second.cursor, signal());
    expect(quiet).toEqual({ items: [], cursor: second.cursor });
    expect(calls).toEqual(['changes:102']);
  });

  it('upgrades a cursor from before the feed (a bare date) without losing or repeating mail', async () => {
    deliver('old', 30);
    deliver('fresh', 1);
    const read = await mail.read(feedAccount, minutesAgo(5), signal());
    expect(ids(read.items)).toEqual(['fresh']);
    expect(read.cursor).toMatch(/\|102$/);
  });

  it('shares one feed read between triggers at the same position; spam only for those that ask', async () => {
    deliver('in');
    deliver('spam', 0, 'junk');
    const cursor = `${minutesAgo(1)}|100`;
    const [plain, withSpam, behind] = await mail.readMany(
      feedAccount,
      [{ cursor }, { cursor, options: { spam: true } }, { cursor: `${minutesAgo(1)}|101` }],
      signal(),
    );
    expect(calls.sort()).toEqual(['changes:100', 'changes:101']);
    expect(ids(plain!.items)).toEqual(['in']);
    expect(ids(withSpam!.items)).toEqual(['in', 'spam']);
    expect(ids(behind!.items)).toEqual([]);
    expect(plain!.cursor).toMatch(/\|102$/);
  });

  it('searches by date once when the feed forgot the position, then follows the feed again', async () => {
    deliver('while-away-1', 60 * 24);
    deliver('while-away-2', 60);
    keptFrom = 102;
    const read = await mail.read(feedAccount, `${minutesAgo(60 * 24 * 2)}|100`, signal());
    expect(ids(read.items).sort()).toEqual(['while-away-1', 'while-away-2']);
    expect(calls).toEqual(['changes:100', 'position', 'search:inbox']);
    expect(read.cursor).toMatch(/\|102$/);
    calls.length = 0;
    deliver('back');
    expect(ids((await mail.read(feedAccount, read.cursor, signal())).items)).toEqual(['back']);
    expect(calls).toEqual(['changes:102']);
  });

  it('takes a burst oldest first across reads and loses nothing', async () => {
    for (let i = 0; i < 120; i++) deliver(`b${i}`);
    const seen: string[] = [];
    let cursor = `${minutesAgo(1)}|100`;
    for (let pass = 0; pass < 3; pass++) {
      const read = await mail.read(feedAccount, cursor, signal());
      seen.push(...ids(read.items));
      cursor = read.cursor;
    }
    expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => `b${i}`));
  });

  it('pages a date search back to the cursor (a mailbox without a feed)', async () => {
    for (let i = 0; i < 45; i++) deliver(`d${i}`, 4 - i * 0.05);
    const read = await mail.read(datedAccount, `!${minutesAgo(5)}`, signal());
    expect(read.items).toHaveLength(45);
    expect(calls).toEqual(['dated:inbox', 'dated:inbox', 'dated:inbox']);
    // A mailbox without a feed keeps a bare date cursor.
    expect(read.cursor).not.toContain('|');
  });

  it('stops a date search after a few pages, keeping the newest mail', async () => {
    for (let i = 0; i < 130; i++) deliver(`d${i}`, 4 - i * 0.02);
    const warn = vi.spyOn(hub.services.logger, 'warn');
    const read = await mail.read(datedAccount, `!${minutesAgo(5)}`, signal());
    // Five pages of 20 (a page repeats the last message of the one before it at its edge).
    expect(read.items.length).toBeGreaterThanOrEqual(95);
    expect(read.items.length).toBeLessThanOrEqual(100);
    expect(ids(read.items)).toContain('d129');
    expect(calls).toHaveLength(5);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ account: datedAccount.id, folder: 'inbox' }),
      expect.stringContaining('more new mail than one date search reads'),
    );
  });

  it('never moves a cursor past now on mail dated in the future', async () => {
    log.push({
      position: 101,
      mail: {
        id: 'future',
        folder: 'inbox',
        subject: 'x',
        date: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
    const before = Date.now();
    const read = await mail.read(datedAccount, minutesAgo(5), signal());
    expect(ids(read.items)).toEqual(['future']);
    expect(Date.parse(read.cursor)).toBeLessThanOrEqual(Date.now());
    expect(Date.parse(read.cursor)).toBeGreaterThanOrEqual(before - 1000);
    // Mail that arrives right after is still new.
    deliver('next');
    expect(ids((await mail.read(datedAccount, read.cursor, signal())).items)).toContain('next');
  });

  it('fires a trigger once per email through the feed, pass after pass', async () => {
    const trigger = await hub.services.triggers.service.create(session, {
      name: 'Work mail',
      when: 'mail',
      do: 'check',
      account: 'feedmail',
    });
    deliver('m1');
    await engine().scanAll('mail', { background: true });
    deliver('m2');
    await engine().scanAll('mail', { background: true });
    await engine().scanAll('mail', { background: true });
    expect(await fired(trigger.id)).toEqual(['m1', 'm2']);
    expect(await hub.services.triggers.store.cursor(trigger.id, feedAccount.id)).toMatch(/\|102$/);
  });

  it('does not read a mailbox whose service an admin switched off, and catches up once it is back', async () => {
    const trigger = await hub.services.triggers.service.create(session, {
      name: 'Work mail',
      when: 'mail',
      do: 'check',
      account: 'feedmail',
    });
    await engine().scanAll('mail', { background: true });
    await hub.services.switches.set({ connectorId: 'feedmail', mode: 'off', reason: 'drill', setBy: 'test' });
    deliver('while-off');
    calls.length = 0;
    await engine().scanAll('mail', { background: true });
    expect(calls).toEqual([]);
    expect(await fired(trigger.id)).toEqual([]);
    await hub.services.switches.clear('feedmail');
    await engine().scanAll('mail', { background: true });
    expect(await fired(trigger.id)).toEqual(['while-off']);
  });

  it('marks a mailbox whose sign-in was revoked, stops polling it, and catches up once it is back', async () => {
    const trigger = await hub.services.triggers.service.create(session, {
      name: 'Work mail',
      when: 'mail',
      do: 'check',
      account: 'feedmail',
    });
    await engine().scanAll('mail', { background: true });
    feedFails = new ConnectorError('auth', 'Token has been expired or revoked.');
    deliver('while-broken');
    await engine().scanAll('mail', { background: true });
    const row = await hub.services.accounts.get(workspaceId, feedAccount.id);
    expect(row).toMatchObject({
      status: 'needs_reauth',
      statusMessage: 'Token has been expired or revoked.',
    });

    // The background passes leave it alone until the owner signs in again.
    calls.length = 0;
    await engine().scanAll('mail', { background: true });
    expect(calls).toEqual([]);

    // The dashboard and the AI app say so on the trigger, not only on the account.
    const [info] = await hub.services.triggers.service.list(workspaceId);
    expect(info!.blocked).toEqual([
      { id: feedAccount.id, account: 'feedmail:work', label: 'Work', reason: 'reauth' },
    ]);
    const browser = new TestBrowser(hub.baseUrl);
    await browser.login();
    const page = await (await browser.request('/app/triggers')).text();
    expect(page).toContain('data-trigger-blocked="reauth"');
    expect(page).toContain(`href="/app/accounts/${feedAccount.id}"`);
    expect(page).toContain('не видит в нём ничего нового');

    feedFails = undefined;
    await hub.services.accounts.markStatus(feedAccount.id, 'active', null);
    await engine().scanAll('mail', { background: true });
    expect(await fired(trigger.id)).toEqual(['while-broken']);
    expect((await hub.services.triggers.service.list(workspaceId))[0]!.blocked).toBeUndefined();
  });

  it('counts mail of the second a new trigger starts as new (mail dates come in whole seconds)', async () => {
    const start = await mail.start();
    log.push({
      position: 101,
      mail: { id: 'same-second', folder: 'inbox', subject: 'x', date: `${start.slice(1, 20)}Z` },
    });
    expect(ids((await mail.read(datedAccount, start, signal())).items)).toEqual(['same-second']);
  });

  it('tells a trigger that acts on its own when a mailbox is sealed in the vault (read only on checks)', () => {
    const sealed = vi.spyOn(hub.services.accounts, 'sealed').mockReturnValue(true);
    const make = (kind: string) => ({ spec: { action: { kind }, filter: {} } }) as never;
    expect(engine().unreadable(make('notify'), feedAccount)).toBe('sealed');
    expect(engine().unreadable(make('check'), feedAccount)).toBeUndefined();
    sealed.mockReturnValue(false);
    expect(engine().unreadable(make('notify'), feedAccount)).toBeUndefined();
    expect(engine().unreadable(make('check'), { ...feedAccount, status: 'needs_reauth' })).toBe('reauth');
  });

  it('backs off a mailbox that keeps failing, honours Retry-After, and resets once it works', async () => {
    const trigger = await hub.services.triggers.service.create(session, {
      name: 'Work mail',
      when: 'mail',
      do: 'check',
      account: 'feedmail',
    });
    await engine().scanAll('mail', { background: true });
    const realNow = Date.now.bind(Date);
    let shift = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
    const reads = () => calls.filter((c) => c.startsWith('changes')).length;
    const pass = async () => {
      calls.length = 0;
      await engine().scanAll('mail', { background: true });
      return reads();
    };

    feedFails = new ConnectorError('upstream', 'Backend Error');
    expect(await pass()).toBe(1); // a blip: tried again on the next pass
    expect(await pass()).toBe(1); // second failure in a row: a minute off
    expect(await pass()).toBe(0);
    shift += 61_000;
    expect(await pass()).toBe(1); // third: two minutes off
    shift += 61_000;
    expect(await pass()).toBe(0);
    // The owner's own check reads it anyway.
    calls.length = 0;
    await engine().scanAll('mail', { background: false, workspaceId });
    expect(reads()).toBe(1);

    feedFails = new ConnectorError('rate_limited', 'Too many requests', { retryAfterSeconds: 600 });
    shift += 300_000;
    expect(await pass()).toBe(1);
    shift += 400_000; // past the doubling, not past Retry-After
    expect(await pass()).toBe(0);
    shift += 300_000;
    feedFails = undefined;
    deliver('after');
    expect(await pass()).toBe(1);
    expect(await pass()).toBe(1); // working again: read every pass
    expect(await fired(trigger.id)).toEqual(['after']);
  });
});
