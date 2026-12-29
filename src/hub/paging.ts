import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CapabilityDefinition } from '../connectors/capabilities.js';
import { canonicalItem, tag, type UnitError, type UnitOutcome } from './merge.js';
import { resultText } from './result.js';

/**
 * Paging of unified list tools (`mail_search`, `messages_list_chats`, `calendar_list_events`…)
 * across accounts. One opaque cursor carries, for every account still listing, where its next items
 * start: the account's own cursor of the page that holds them (`c`) and the last item already shown
 * (its sort key `k` and the ids shown with that key). The next call fetches that page again and
 * drops everything up to that item, so mail that arrives mid-listing (and shifts a service's
 * offset-based pages) neither repeats an item nor skips one. Pure functions, covered by tests.
 */

/** Where one account continues. `c` absent: its first page. */
export interface AccountPosition {
  c?: string;
  /** Sort key of the last item shown (`null`: the item had none, so it sorted last). */
  k?: string | null;
  /** Ids shown with that key (or, without a sort field, every id shown from page `c`). */
  ids?: string[];
}

export interface ListCursor {
  v: 1;
  /** Fingerprint of the arguments, so a cursor is not reused for another search. */
  q: string;
  /** Accounts that still have items, by account key. */
  a: Record<string, AccountPosition>;
}

/** One native page of one account: the canonical items and the cursor it was fetched with. */
export interface FetchedPage {
  from?: string;
  items: unknown[];
  nextCursor?: string;
}

export interface AccountListing extends UnitOutcome {
  service?: string;
  /** Pages fetched for this call, in order (none when the account failed). */
  pages: FetchedPage[];
  /** The position the account started this call from. */
  position: AccountPosition;
}

/** Native pages one account may fetch in one call to fill a page of the merged list. */
export const MAX_PAGES_PER_ACCOUNT = 3;
/** Ids kept per account at the boundary; more equal keys than this would be rare. */
const MAX_BOUNDARY_IDS = 300;

export function queryFingerprint(args: Record<string, unknown>): string {
  const { cursor: _cursor, limit: _limit, ...rest } = args;
  const sorted = Object.fromEntries(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256').update(JSON.stringify(sorted)).digest('base64url').slice(0, 16);
}

export function encodeListCursor(cursor: ListCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** The cursor, or a reason it cannot be used. */
export function decodeListCursor(value: string, fingerprint: string): ListCursor | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    parsed = undefined;
  }
  // The AI passes the cursor back, so it is outside input: a hand-made one must be refused here,
  // not crash the paging code that trusts its shape.
  const checked = CursorShape.safeParse(parsed);
  if (!checked.success)
    return { error: 'Invalid cursor: pass nextCursor from the previous result unchanged.' };
  const cursor = checked.data;
  if (cursor.q !== fingerprint)
    return {
      error:
        'This cursor belongs to a call with other arguments: repeat that call with the same arguments, or start again without cursor.',
    };
  return cursor;
}

const CursorShape: z.ZodType<ListCursor> = z.object({
  v: z.literal(1),
  q: z.string(),
  a: z.record(
    z.string(),
    z.object({
      c: z.string().optional(),
      k: z.string().nullable().optional(),
      ids: z.array(z.string()).optional(),
    }),
  ),
});

/** How many of a page's items come after the position (canonical items only). */
export function freshItems(
  capability: CapabilityDefinition,
  position: AccountPosition,
  items: unknown[],
): number {
  return items.filter((raw) => {
    const item = canonicalItem(capability, raw);
    return item !== undefined && afterPosition(item, position, capability);
  }).length;
}

/** The sort key of a canonical item (`null` when it has none: such items sort last). */
function keyOf(item: Record<string, unknown>, field: string | undefined): string | null {
  if (!field) return null;
  const value = item[field];
  return typeof value === 'string' && value ? value : null;
}

/**
 * Order of two keys in the listing: negative when `a` is shown before `b`. Mirrors `sortItems`:
 * keys without a value go last; dates compare as moments, then as text.
 */
export function compareKeys(a: string | null, b: string | null, order: 'asc' | 'desc'): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const cmp = Date.parse(a) - Date.parse(b) || a.localeCompare(b);
  return order === 'asc' ? cmp : -cmp;
}

/** Whether an item comes after the position (was not shown yet). */
export function afterPosition(
  item: Record<string, unknown>,
  position: AccountPosition,
  capability: Pick<CapabilityDefinition, 'sortBy' | 'sortOrder'>,
): boolean {
  const id = typeof item.id === 'string' ? item.id : undefined;
  const shown = id !== undefined && (position.ids ?? []).includes(id);
  if (!capability.sortBy || position.k === undefined) return !shown;
  const cmp = compareKeys(keyOf(item, capability.sortBy), position.k ?? null, capability.sortOrder ?? 'desc');
  return cmp > 0 || (cmp === 0 && !shown);
}

interface Candidate {
  account: string;
  service?: string;
  item: Record<string, unknown>;
  key: string | null;
  /** Native cursor of the page the item came from. */
  from?: string;
  /** Position in the account's own order. */
  index: number;
}

export interface MergedPage {
  data?: {
    items: unknown[];
    nextCursor?: string;
    hint?: string;
    errors?: UnitError[];
    skipped?: string;
  };
  errors: UnitError[];
  /** Builds the cursor once the caller knows how many items it really shows (after a size cut). */
  cursorAfter(shown: number): string | undefined;
}

/**
 * Merges one page of a unified list. Items are canonical, tagged, sorted; the page stops at `limit`
 * and never runs past the last fetched item of an account that has more (its next items could sort
 * earlier). `cursorAfter(n)` gives the cursor for the first `n` items of the page.
 */
export function mergeListPage(
  capability: CapabilityDefinition,
  listings: AccountListing[],
  limit: number,
  fingerprint: string,
): MergedPage {
  const errors = listings
    .filter((l) => l.result.isError)
    .map((l) => ({ account: l.account, error: resultText(l.result).slice(0, 300) }));
  const order = capability.sortOrder ?? 'desc';
  let invalid = 0;
  const lists: Candidate[][] = listings.map((listing) => {
    const out: Candidate[] = [];
    for (const page of listing.pages) {
      for (const raw of page.items) {
        const item = canonicalItem(capability, raw);
        if (!item) {
          invalid++;
          continue;
        }
        if (!afterPosition(item, listing.position, capability)) continue;
        if (out.some((c) => c.item.id === item.id)) continue;
        out.push({
          account: listing.account,
          ...(listing.service ? { service: listing.service } : {}),
          item,
          key: keyOf(item, capability.sortBy),
          ...(page.from ? { from: page.from } : {}),
          index: out.length,
        });
      }
    }
    return out;
  });
  // The merged order: by key when there is one, otherwise one from each account in turn.
  const merged: Candidate[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) for (const list of lists) if (i < list.length) merged.push(list[i]!);
  if (capability.sortBy) merged.sort((a, b) => compareKeys(a.key, b.key, order) || a.index - b.index);

  // An account with more items than it fetched ends the page at its last fetched item.
  let end = Math.min(limit, merged.length);
  listings.forEach((listing, n) => {
    const last = listing.pages.at(-1);
    const list = lists[n]!;
    if (!last?.nextCursor || listing.result.isError || list.length === 0) return;
    const at = merged.indexOf(list.at(-1)!);
    if (capability.sortBy && at + 1 < end) end = at + 1;
  });
  const page = merged.slice(0, end);

  const hasMore = (shown: Candidate[]) =>
    listings.some((listing, n) => {
      if (listing.result.isError) return true;
      const list = lists[n]!;
      const left = list.filter((c) => !shown.includes(c)).length;
      return left > 0 || Boolean(listing.pages.at(-1)?.nextCursor);
    });

  const cursorAfter = (count: number): string | undefined => {
    const shown = page.slice(0, Math.max(0, Math.min(count, page.length)));
    if (!hasMore(shown)) return undefined;
    const accounts: Record<string, AccountPosition> = {};
    listings.forEach((listing, n) => {
      const list = lists[n]!;
      const left = list.filter((c) => !shown.includes(c)).length;
      const more = Boolean(listing.pages.at(-1)?.nextCursor);
      if (!listing.result.isError && left === 0 && !more) return; // done
      const mine = shown.filter((c) => c.account === listing.account);
      const lastPage = listing.pages.at(-1);
      // Where its next items start: the page of its last item shown, or where it stood; a page it
      // fetched with nothing new on it is behind it.
      const c = mine.length
        ? mine.at(-1)!.from
        : !listing.result.isError && list.length === 0 && lastPage?.nextCursor
          ? lastPage.nextCursor
          : listing.position.c;
      // The page shows a prefix of the merged order, so every account continues after its last
      // item, also one with nothing on it: mail that arrived meanwhile sorts before it.
      const last = shown.at(-1);
      if (!capability.sortBy || !last) {
        const ids = [...new Set([...(listing.position.ids ?? []), ...mine.map((m) => String(m.item.id))])];
        accounts[listing.account] = {
          ...(c ? { c } : {}),
          ...(listing.position.k !== undefined ? { k: listing.position.k } : {}),
          ...(ids.length ? { ids: ids.slice(-MAX_BOUNDARY_IDS) } : {}),
        };
        return;
      }
      const carried = listing.position.k === last.key ? (listing.position.ids ?? []) : [];
      const ids = [
        ...new Set([...carried, ...mine.filter((m) => m.key === last.key).map((m) => String(m.item.id))]),
      ].slice(-MAX_BOUNDARY_IDS);
      accounts[listing.account] = { ...(c ? { c } : {}), k: last.key, ...(ids.length ? { ids } : {}) };
    });
    if (Object.keys(accounts).length === 0) return undefined;
    return encodeListCursor({ v: 1, q: fingerprint, a: accounts });
  };

  const okCount = listings.filter((l) => !l.result.isError).length;
  if (okCount === 0) return { errors, cursorAfter: () => undefined };
  const next = cursorAfter(page.length);
  return {
    data: {
      items: page.map((c) => tag(c.item, c.account, c.service)),
      ...(next
        ? {
            nextCursor: next,
            hint: 'There are more results: call again with the same arguments and this cursor.',
          }
        : {}),
      ...(errors.length ? { errors } : {}),
      ...(invalid ? { skipped: `${invalid} items in an unexpected format were left out` } : {}),
    },
    errors,
    cursorAfter,
  };
}
