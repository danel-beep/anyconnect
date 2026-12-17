import { describe, expect, it } from 'vitest';
import { getCapability } from '../src/connectors/capabilities.js';
import {
  type AccountListing,
  type AccountPosition,
  decodeListCursor,
  encodeListCursor,
  type FetchedPage,
  freshItems,
  MAX_PAGES_PER_ACCOUNT,
  mergeListPage,
  queryFingerprint,
} from '../src/hub/paging.js';
import { dataResult, errorResult } from '../src/hub/result.js';

/**
 * Paging of unified list tools over several accounts (src/hub/paging.ts), against simulated
 * services whose pages are offsets into a list that keeps changing, like Gmail's and Slack's.
 */

interface Mail {
  id: string;
  date: string;
  subject?: string;
}

/** A mailbox that pages by offset, newest first; mail arriving shifts later pages. */
class Mailbox {
  mail: Mail[] = [];
  constructor(
    readonly name: string,
    count: number,
    start: number,
    step: number,
  ) {
    for (let i = 0; i < count; i++) this.add(start + i * step);
  }
  add(at: number): Mail {
    const mail = { id: `${this.name}-${this.mail.length + 1}`, date: new Date(at).toISOString() };
    this.mail.push(mail);
    return mail;
  }
  page(cursor: string | undefined, limit: number): FetchedPage {
    const sorted = [...this.mail].sort((a, b) => b.date.localeCompare(a.date));
    const offset = Number(cursor ?? 0);
    return {
      ...(cursor ? { from: cursor } : {}),
      items: sorted.slice(offset, offset + limit),
      ...(offset + limit < sorted.length ? { nextCursor: String(offset + limit) } : {}),
    };
  }
}

const capability = getCapability('mail.search')!;

/** One call of a unified list tool, as the hub makes it (see `runCapabilityTool`). */
function call(boxes: Mailbox[], limit: number, cursor?: string, failing?: string) {
  const fingerprint = queryFingerprint({ query: 'x' });
  let positions: Record<string, AccountPosition> | undefined;
  if (cursor) {
    const decoded = decodeListCursor(cursor, fingerprint);
    if ('error' in decoded) throw new Error(decoded.error);
    positions = decoded.a;
  }
  const listings: AccountListing[] = boxes
    .filter((box) => !positions || box.name in positions)
    .map((box) => {
      const position = positions?.[box.name] ?? {};
      if (box.name === failing)
        return { account: box.name, result: errorResult('Token expired'), pages: [], position };
      const pages: FetchedPage[] = [];
      let native = position.c;
      let fresh = 0;
      for (let n = 0; n < MAX_PAGES_PER_ACCOUNT; n++) {
        const page = box.page(native, limit);
        pages.push(page);
        fresh += freshItems(capability, position, page.items);
        if (!page.nextCursor || fresh >= limit) break;
        native = page.nextCursor;
      }
      return { account: box.name, service: 'gmail', result: dataResult(null), pages, position };
    });
  return mergeListPage(capability, listings, limit, fingerprint);
}

/** Ids in the order of a merged list: by date, newest first (items with equal times in any order). */
function expectNewestFirst(ids: string[], boxes: Mailbox[]) {
  const dates = new Map(boxes.flatMap((b) => b.mail).map((m) => [m.id, m.date]));
  const shown = ids.map((id) => dates.get(id)!);
  expect(shown).toEqual([...shown].sort((a, b) => b.localeCompare(a)));
}

type Page = { items: Array<Mail & { account: string }>; nextCursor?: string; hint?: string };

describe('paging unified lists across accounts', () => {
  it('pages through every item once, newest first, with an honest "there is more" until the end', () => {
    const boxes = [
      new Mailbox('big', 230, Date.UTC(2026, 0, 1), 60_000),
      new Mailbox('small', 7, Date.UTC(2026, 0, 1, 1), 3_600_000),
    ];
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const data = call(boxes, 20, cursor).data as Page;
      seen.push(...data.items.map((m) => m.id));
      cursor = data.nextCursor;
      if (cursor) expect(data.hint).toMatch(/more results/);
      pages++;
    } while (cursor && pages < 100);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(237);
    expect(new Set(seen)).toEqual(new Set(boxes.flatMap((b) => b.mail.map((m) => m.id))));
    // Not just the same set: the order of one sorted list.
    expectNewestFirst(seen, boxes);
  });

  it('neither repeats nor skips when new mail arrives between pages', () => {
    const boxes = [
      new Mailbox('a', 120, Date.UTC(2026, 0, 1), 60_000),
      new Mailbox('b', 90, Date.UTC(2026, 0, 1), 90_000),
    ];
    const before = boxes.flatMap((b) => b.mail).sort((x, y) => y.date.localeCompare(x.date));
    const seen: string[] = [];
    let cursor: string | undefined;
    let now = Date.UTC(2026, 5, 1);
    for (let page = 0; page < 40; page++) {
      const data = call(boxes, 15, cursor).data as Page;
      seen.push(...data.items.map((m) => m.id));
      cursor = data.nextCursor;
      if (!cursor) break;
      // Each mailbox gets new mail (newer than anything listed) before the next page.
      for (const box of boxes)
        for (let i = 0; i < 4; i++) {
          now += 1000;
          box.add(now);
        }
    }
    expect(cursor).toBeUndefined();
    expect(new Set(seen).size).toBe(seen.length);
    // Every message that existed when the listing started was shown, in order.
    expect(new Set(seen)).toEqual(new Set(before.map((m) => m.id)));
    expect(seen).toHaveLength(before.length);
    expectNewestFirst(seen, boxes);
  });

  it('does not let mail that arrived later into a mailbox that had nothing on the earlier pages', () => {
    const recent = new Mailbox('recent', 60, Date.UTC(2026, 5, 1), 1000);
    const old = new Mailbox('old', 10, Date.UTC(2025, 0, 1), 1000);
    const first = call([recent, old], 10).data as Page;
    expect(first.items.every((m) => m.account === 'recent')).toBe(true);
    const arrived = old.add(Date.UTC(2026, 11, 1));
    const second = call([recent, old], 10, first.nextCursor).data as Page;
    expect(second.items.map((m) => m.id)).not.toContain(arrived.id);
  });

  it('keeps items with the same time apart by id', () => {
    const box = new Mailbox('same', 0, 0, 0);
    for (let i = 0; i < 45; i++) box.add(Date.UTC(2026, 0, 1));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const data = call([box], 10, cursor).data as Page;
      seen.push(...data.items.map((m) => m.id));
      cursor = data.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(45);
  });

  it('never runs past an account that has more than it fetched', () => {
    // "dense" has 3 pages of mail newer than all of "sparse": a page stops at what dense fetched.
    const dense = new Mailbox('dense', 100, Date.UTC(2026, 3, 1), 1000);
    const sparse = new Mailbox('sparse', 5, Date.UTC(2026, 0, 1), 1000);
    const data = call([dense, sparse], 10).data as Page;
    expect(data.items.every((m) => m.account === 'dense')).toBe(true);
    expect(data.items).toHaveLength(10);
  });

  it('continues after the items a size cut kept', () => {
    const box = new Mailbox('box', 30, Date.UTC(2026, 0, 1), 1000);
    const first = call([box], 20);
    const cut = first.cursorAfter(7)!;
    const next = call([box], 20, cut).data as Page;
    const shown = (first.data as Page).items.slice(0, 7).map((m) => m.id);
    expect(next.items[0]!.id).toBe((box.page(undefined, 30).items[7] as Mail).id);
    expect(next.items.map((m) => m.id)).not.toEqual(expect.arrayContaining(shown.slice(0, 1)));
  });

  it('keeps a failing account in the cursor and reports it', () => {
    const boxes = [new Mailbox('ok', 3, Date.UTC(2026, 0, 1), 1000), new Mailbox('bad', 3, 0, 1000)];
    const first = call(boxes, 10, undefined, 'bad');
    const data = first.data as Page & { errors: unknown[] };
    expect(data.items).toHaveLength(3);
    expect(data.errors).toEqual([{ account: 'bad', error: 'Token expired' }]);
    // The failed account is tried again with the cursor; the finished one is not.
    const again = call(boxes, 10, data.nextCursor).data as Page;
    expect(again.items.map((m) => m.account)).toEqual(['bad', 'bad', 'bad']);
    expect(again.nextCursor).toBeUndefined();
  });

  it('rejects a cursor of another call or a damaged one', () => {
    const cursor = encodeListCursor({ v: 1, q: queryFingerprint({ query: 'a' }), a: { x: {} } });
    expect(decodeListCursor(cursor, queryFingerprint({ query: 'b' }))).toEqual({
      error: expect.stringContaining('other arguments'),
    });
    expect(decodeListCursor('not-a-cursor', 'q')).toEqual({ error: expect.stringContaining('Invalid') });
    // The page size may change between pages.
    expect(queryFingerprint({ query: 'a', limit: 5 })).toBe(queryFingerprint({ limit: 50, query: 'a' }));
  });

  it('merges canonical fields only and counts items of another shape', () => {
    const merged = mergeListPage(
      getCapability('messages.search')!,
      [
        {
          account: 'telegram:main',
          service: 'telegram',
          result: dataResult(null),
          position: {},
          pages: [
            {
              items: [
                { id: 't1', date: '2026-11-01T10:00:00Z', text: 'old', secret: 'x' },
                { text: 'no id' },
              ],
            },
          ],
        },
        { account: 'whatsapp:home', result: errorResult('offline'), pages: [], position: {} },
      ],
      5,
      'q',
    );
    expect(merged.data).toMatchObject({
      items: [{ service: 'telegram', account: 'telegram:main', id: 't1', text: 'old' }],
      errors: [{ account: 'whatsapp:home', error: 'offline' }],
      skipped: expect.stringContaining('1 items'),
    });
    expect((merged.data!.items[0] as Record<string, unknown>).secret).toBeUndefined();
  });
});
