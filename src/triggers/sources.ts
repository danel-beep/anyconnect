import { type CapabilityId, getCapability } from '../connectors/capabilities.js';
import type { ConnectorResolver } from '../connectors/registry.js';
import { actionCapabilities, type ConnectorDefinition, ConnectorError } from '../connectors/sdk.js';
import type { AccountRow, AccountService } from '../core/accounts.js';
import { listOf } from '../hub/merge.js';
import { isSetupConnector } from '../hub/setup-tools.js';
import type { Logger } from '../logger.js';
import type { MessageStore } from '../messaging/store.js';
import { DEFAULT_MINUTES_BEFORE, type TriggerItem } from './spec.js';

/**
 * Where events come from. A source lists the accounts it can read, gives a cursor at the current
 * end of an account's feed (a new trigger never fires on old items) and reads what came after a
 * cursor. Messengers read the hub's own synced copy (free, instant); mailboxes and calendars are
 * asked through the shared `mail.search` and `calendar.list_events` interfaces on a schedule. A new
 * source (webhooks) is one more implementation registered with the engine.
 */
export interface EventSource {
  source: TriggerItem['source'];
  /** Accounts of the workspace this source reads (enabled ones). */
  accounts(workspaceId: string): Promise<AccountRow[]>;
  /** Whether this source reads the account (by its service). */
  reads(account: AccountRow): Promise<boolean>;
  /**
   * Sources whose items land in the hub's own store can tell where something arrived: the
   * accounts that got an item after `since` (a mark an earlier call returned; without it, or when
   * the source cannot tell, `accountIds` is absent: read everything) and the mark of now. Lets the
   * regular catch-up pass skip the accounts where nothing happened, which is nearly all of them.
   */
  changes?(since: string | undefined): Promise<{ mark: string; accountIds?: string[] }>;
  start(account: AccountRow): Promise<string>;
  read(
    account: AccountRow,
    cursor: string,
    signal: AbortSignal,
    options?: ReadOptions,
  ): Promise<{ items: TriggerItem[]; cursor: string }>;
  /**
   * Sources whose read costs a request to the service (a mailbox) answer several cursors of one
   * account from a single fetch: every trigger watching the mailbox shares it. Results come in the
   * order of `requests`. Sources that read the hub's own store do not need it.
   */
  readMany?(account: AccountRow, requests: ReadRequest[], signal: AbortSignal): Promise<ReadResult[]>;
  /** The newest items of about the last day, newest first (to try a trigger on a real one). */
  recent(account: AccountRow, signal: AbortSignal, options?: ReadOptions): Promise<TriggerItem[]>;
}

export interface ReadRequest {
  cursor: string;
  options?: ReadOptions;
}

export interface ReadResult {
  items: TriggerItem[];
  cursor: string;
}

/** How far back `recent` looks, and how many items it returns at most. */
const RECENT_HOURS = 24;
const RECENT_ITEMS = 20;

/** What one trigger reads beyond the default (each trigger has its own cursor on each account). */
export interface ReadOptions {
  /** Mail: the spam folder too. */
  spam?: boolean;
  /** Calendar: how many minutes before an event starts it counts as an event of the feed. */
  minutesBefore?: number;
}

/** The action of a service that implements a shared interface (not a messenger, not a setup tool). */
async function capabilityAction(connectors: ConnectorResolver, account: AccountRow, id: CapabilityId) {
  if (isSetupConnector(account.connectorId)) return undefined;
  const connector = await connectors.get(account.workspaceId, account.connectorId);
  if (!connector || connector.messenger) return undefined;
  for (const action of connector.actions) {
    const binding = actionCapabilities(action).find((b) => b.id === id);
    if (binding) return { connector, action, binding };
  }
  return undefined;
}

/** The enabled accounts of a workspace a source reads. */
async function readable(
  accounts: AccountService,
  source: Pick<EventSource, 'reads'>,
  workspaceId: string,
): Promise<AccountRow[]> {
  const out: AccountRow[] = [];
  for (const row of await triggerWatchable(accounts, await accounts.list(workspaceId)))
    if (row.enabled && (await source.reads(row))) out.push(row);
  return out;
}

/**
 * The accounts a trigger may watch. In a team only the team's own accounts: a member's own account
 * is private to them (`memberAccess`, admins included), while a trigger hands what arrives to the
 * member who made it (notices, tests, an AI run) and to the team's trigger log, which every member
 * reads. Personal workspaces have one person: every account.
 */
export async function triggerWatchable(
  accounts: Pick<AccountService, 'teamWorkspaces'>,
  rows: AccountRow[],
): Promise<AccountRow[]> {
  const teams = await accounts.teamWorkspaces(rows.map((row) => row.workspaceId));
  return teams.size ? rows.filter((row) => !teams.has(row.workspaceId) || row.ownerUserId === null) : rows;
}

/**
 * Who the hub itself writes as. Its notices and confirmation requests reach the owner's own
 * accounts (the hub's Telegram bot in their personal Telegram, a notice email in their inbox), and
 * a trigger that watches those accounts and notifies must not fire on its own notice: that would be
 * a loop the loop guard only slows down. Items from these senders are not events.
 */
export interface HubSenders {
  /** By messenger connector id: external ids of the chats the hub writes from (its bot's user id). */
  chats?: Record<string, string[]>;
  /** Addresses the hub's own email comes from. */
  mail?: string[];
}

/** Incoming messenger messages (Telegram, WhatsApp, bots…) from the hub's message store. */
export class MessageSource implements EventSource {
  readonly source = 'message' as const;

  constructor(
    private readonly deps: {
      accounts: AccountService;
      connectors: ConnectorResolver;
      store: MessageStore;
      hubSenders?: HubSenders;
    },
  ) {}

  /** By account: the stored chats the hub writes from, once found (a chat id never changes). */
  private readonly hubChats = new Map<string, Set<string>>();

  /** The account's chats with the hub itself (see {@link HubSenders}): their messages are not events. */
  private async ownChats(account: AccountRow): Promise<Set<string>> {
    const externalIds = this.deps.hubSenders?.chats?.[account.connectorId] ?? [];
    const found = this.hubChats.get(account.id) ?? new Set<string>();
    // A chat not there yet (the owner has not started the hub's bot) is looked up again next read.
    if (found.size >= externalIds.length) return found;
    for (const externalId of externalIds) {
      const chat = await this.deps.store.findChatByExternalId(account.id, externalId);
      if (chat) found.add(chat.id);
    }
    if (found.size) this.hubChats.set(account.id, found);
    return found;
  }

  accounts(workspaceId: string): Promise<AccountRow[]> {
    return readable(this.deps.accounts, this, workspaceId);
  }

  async reads(account: AccountRow): Promise<boolean> {
    const connector = await this.deps.connectors.get(account.workspaceId, account.connectorId);
    return connector?.messenger !== undefined;
  }

  async changes(since: string | undefined): Promise<{ mark: string; accountIds?: string[] }> {
    const after = since === undefined ? undefined : Number(since);
    const { latest, accountIds } = await this.deps.store.arrivedSince(after);
    return { mark: String(latest), ...(accountIds ? { accountIds } : {}) };
  }

  start(account: AccountRow): Promise<string> {
    return this.deps.store.replyCursor(account.id);
  }

  async read(account: AccountRow, cursor: string): Promise<{ items: TriggerItem[]; cursor: string }> {
    return this.page(account, { cursor, sinceHours: 1, limit: 50 });
  }

  async recent(account: AccountRow): Promise<TriggerItem[]> {
    // The store reads oldest first: the last hour first keeps a busy day's newest messages in reach.
    for (const sinceHours of [1, RECENT_HOURS]) {
      const { items } = await this.page(account, { sinceHours, limit: 500 });
      if (items.length) return items.reverse().slice(0, RECENT_ITEMS);
    }
    return [];
  }

  private async page(
    account: AccountRow,
    query: { cursor?: string; sinceHours: number; limit: number },
  ): Promise<{ items: TriggerItem[]; cursor: string }> {
    const page = await this.deps.store.whatsNew([account.id], { ...query, includeOwn: false });
    const own = page.messages.length ? await this.ownChats(account) : new Set<string>();
    const items: TriggerItem[] = page.messages
      .filter((m) => m.direction === 'in' && !m.deleted && !own.has(m.chatId))
      .map((m) => ({
        source: 'message',
        service: account.connectorId,
        account: account.name,
        id: m.id,
        chat: m.chatId,
        chatTitle: m.chatTitle,
        ...(m.sender?.name || m.sender?.id ? { from: m.sender.name ?? m.sender.id } : {}),
        text: [m.text, ...m.attachments.map((a) => `[${a.kind}${a.name ? `: ${a.name}` : ''}]`)]
          .filter(Boolean)
          .join(' '),
        at: m.sentAt,
      }));
    return { items, cursor: page.cursor };
  }
}

/** How far back a date search looks before the cursor: mail can arrive with an older date. */
const MAIL_OVERLAP_MS = 10 * 60_000;
/** A date search reads pages of this many messages, at most this many pages per folder. */
const MAIL_PAGE = 20;
const MAIL_PAGES = 5;
/** New messages one change-feed read takes at most; the rest wait for the next pass. */
const FEED_LIMIT = 50;

/**
 * Where a trigger stands on a mailbox: `[!]<time>[|<position>]`. The time is how far a date search
 * has looked (`!`: nothing at or before it is new, no overlap); the position, on a mailbox with a
 * change feed (`mailFeed`), is where the feed was read up to. Older cursors are a bare time.
 */
interface MailCursor {
  strict: boolean;
  after: number;
  position?: string;
}

function parseMailCursor(cursor: string, now: number): MailCursor {
  const bar = cursor.indexOf('|');
  const time = bar < 0 ? cursor : cursor.slice(0, bar);
  const position = bar < 0 ? '' : cursor.slice(bar + 1);
  const strict = time.startsWith('!');
  return {
    strict,
    after: Date.parse(strict ? time.slice(1) : time) || now,
    ...(position ? { position } : {}),
  };
}

const mailCursor = (at: number, position: string | undefined) =>
  `${new Date(at).toISOString()}${position ? `|${position}` : ''}`;

type MailAction = NonNullable<Awaited<ReturnType<typeof capabilityAction>>>;

/**
 * New email in any mailbox that implements `mail.search` (Gmail, Outlook, IMAP…).
 *
 * A mailbox whose connector has a change feed (`mailFeed`, Gmail's history) is read through it: a
 * quiet mailbox costs one small request a pass, a message is fetched once, and a burst is taken
 * oldest first across as many passes as it needs. The first read of a cursor, and a read whose
 * feed position the service no longer keeps (Gmail keeps about a week), search by date instead
 * and start the feed from there. Other mailboxes are always searched by date.
 */
export class MailSource implements EventSource {
  readonly source = 'mail' as const;

  constructor(
    private readonly deps: {
      accounts: AccountService;
      connectors: ConnectorResolver;
      logger: Logger;
      hubSenders?: HubSenders;
    },
  ) {}

  /** Mail the hub itself sent (its notices, see {@link HubSenders}): not an event. */
  private fromHub(from: string | undefined): boolean {
    const addresses = this.deps.hubSenders?.mail;
    if (!from || !addresses?.length) return false;
    const sender = (/<([^<>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
    return addresses.some((address) => address.toLowerCase() === sender);
  }

  accounts(workspaceId: string): Promise<AccountRow[]> {
    return readable(this.deps.accounts, this, workspaceId);
  }

  async reads(account: AccountRow): Promise<boolean> {
    return (await capabilityAction(this.deps.connectors, account, 'mail.search')) !== undefined;
  }

  /** `!` marks a cursor no read has moved yet: nothing at or before it is new (no overlap). */
  async start(): Promise<string> {
    return `!${new Date().toISOString()}`;
  }

  async recent(account: AccountRow, signal: AbortSignal, options: ReadOptions = {}): Promise<TriggerItem[]> {
    const since = Date.now() - RECENT_HOURS * 3_600_000 + MAIL_OVERLAP_MS;
    const [result] = await this.readAll(
      account,
      [{ cursor: `!${new Date(since).toISOString()}`, options }],
      signal,
      { feed: false },
    );
    return (result?.items ?? []).sort((a, b) => b.at.localeCompare(a.at)).slice(0, RECENT_ITEMS);
  }

  async read(
    account: AccountRow,
    cursor: string,
    signal: AbortSignal,
    options: ReadOptions = {},
  ): Promise<ReadResult> {
    const [result] = await this.readMany(account, [{ cursor, options }], signal);
    return result ?? { items: [], cursor };
  }

  /**
   * One read of the mailbox for every cursor on it: cursors at the same feed position share one
   * feed read; the rest share one date search from the earliest of them (spam included when any
   * asks). Each request then takes what is new past its own cursor.
   */
  readMany(account: AccountRow, requests: ReadRequest[], signal: AbortSignal): Promise<ReadResult[]> {
    return this.readAll(account, requests, signal, { feed: true });
  }

  private async readAll(
    account: AccountRow,
    requests: ReadRequest[],
    signal: AbortSignal,
    options: { feed: boolean },
  ): Promise<ReadResult[]> {
    const found = await capabilityAction(this.deps.connectors, account, 'mail.search');
    if (!found || requests.length === 0) return requests.map(({ cursor }) => ({ items: [], cursor }));
    const now = Date.now();
    const cursors = requests.map(({ cursor }) => parseMailCursor(cursor, now));
    const ctx = await this.deps.accounts.buildContext(found.connector as ConnectorDefinition, account, {
      signal,
      logger: this.deps.logger.child({ connector: account.connectorId, account: account.id }),
    });
    const feed = options.feed ? found.connector.mailFeed : undefined;
    const results: ReadResult[] = requests.map(({ cursor }) => ({ items: [], cursor }));
    const byDate: number[] = [];

    if (feed) {
      const atPosition = new Map<string, number[]>();
      cursors.forEach(({ position }, index) => {
        if (position) atPosition.set(position, [...(atPosition.get(position) ?? []), index]);
        else byDate.push(index);
      });
      for (const [position, indexes] of atPosition) {
        const spam = indexes.some((index) => requests[index]!.options?.spam);
        const page = await feed.changes(ctx, { position, limit: FEED_LIMIT, spam });
        if (page.expired) {
          this.deps.logger.info({ account: account.id }, 'mail feed position expired; searching by date');
          byDate.push(...indexes);
          continue;
        }
        // An unchanged position leaves the cursor as it is: a quiet mailbox writes nothing.
        if (page.position === position && page.items.length === 0) continue;
        for (const index of indexes) {
          const items = page.items
            .filter((entry) => entry.folder === 'inbox' || requests[index]!.options?.spam)
            .filter((entry) => !this.fromHub(entry.from))
            .map((entry) => mailItem(account, { ...entry, at: Date.parse(entry.date ?? '') || now }));
          // Everything up to now came through the feed: a later date search starts here.
          results[index] = { items, cursor: mailCursor(now, page.position) };
        }
      }
    } else {
      byDate.push(...requests.keys());
    }
    if (byDate.length === 0) return results;

    // The feed's position before the search: mail that arrives during it is in the feed (a repeat
    // of what the search found is dropped by the event key).
    const position = feed ? await feed.position(ctx) : undefined;
    const dated = await this.searchByDate(
      found,
      ctx,
      account,
      byDate.map((index) => ({ cursor: cursors[index]!, spam: requests[index]!.options?.spam === true })),
      now,
    );
    byDate.forEach((index, k) => {
      results[index] = { items: dated[k]!.items, cursor: mailCursor(dated[k]!.at, position) };
    });
    return results;
  }

  /**
   * New mail by date: one search of the inbox (and of spam when any entry asks) from the earliest
   * cursor, a page at a time back to it. Each entry takes what is past its own cursor and moves to
   * the newest date it saw, never past now (a message dated in the future would blind it).
   */
  private async searchByDate(
    found: MailAction,
    ctx: Awaited<ReturnType<AccountService['buildContext']>>,
    account: AccountRow,
    entries: Array<{ cursor: MailCursor; spam: boolean }>,
    now: number,
  ): Promise<Array<{ items: TriggerItem[]; at: number }>> {
    const since = new Date(Math.min(...entries.map((e) => e.cursor.after)) - MAIL_OVERLAP_MS).toISOString();
    // New mail is what lands in the inbox (not the user's own sent mail), and in spam when asked.
    const folders = entries.some((e) => e.spam) ? (['inbox', 'junk'] as const) : (['inbox'] as const);
    const capability = getCapability('mail.search');
    const mail: Record<string, FetchedMail[]> = {};
    for (const folder of folders) {
      const seen = new Map<string, FetchedMail>();
      let until: string | undefined;
      try {
        for (let page = 0; ; page += 1) {
          const canonical = { since, limit: MAIL_PAGE, folder, ...(until ? { until } : {}) };
          const input = found.binding.mapInput ? found.binding.mapInput(canonical) : canonical;
          const raw = await found.action.run(found.action.input.parse(input), ctx);
          const output = found.binding.mapOutput ? found.binding.mapOutput(raw, canonical) : raw;
          const list = listOf(output);
          let fresh = 0;
          for (const entry of (list?.items ?? []) as Array<Record<string, unknown>>) {
            const parsed = capability?.output.safeParse(entry);
            const item = (parsed?.success ? parsed.data : entry) as Omit<FetchedMail, 'at'> & {
              date?: string;
            };
            if (!item.id || seen.has(item.id)) continue;
            seen.set(item.id, { ...item, at: Date.parse(item.date ?? '') || now });
            fresh += 1;
          }
          // Searches list newest first: a full page means older mail may be waiting behind it.
          const full = Boolean(list?.nextCursor) || (list?.items.length ?? 0) >= MAIL_PAGE;
          if (!full || fresh === 0) break;
          if (page + 1 >= MAIL_PAGES) {
            this.deps.logger.warn(
              { account: account.id, folder, read: seen.size },
              'more new mail than one date search reads; the oldest is left out',
            );
            break;
          }
          until = new Date(Math.min(...[...seen.values()].map((m) => m.at))).toISOString();
        }
      } catch (error) {
        // A mailbox without a spam folder still delivers its inbox.
        if (folder === 'inbox' || !(error instanceof ConnectorError && error.kind === 'not_found'))
          throw error;
      }
      mail[folder] = [...seen.values()];
    }
    return entries.map(({ cursor: { strict, after }, spam }) => {
      const list = [...(mail.inbox ?? []), ...(spam ? (mail.junk ?? []) : [])];
      let newest = after;
      const items: TriggerItem[] = [];
      for (const entry of list) {
        newest = Math.max(newest, entry.at);
        // Items at or before the cursor were seen by an earlier read; the overlap only catches late
        // arrivals, and the event key keeps a repeat from firing twice. Mail dates often come in
        // whole seconds: mail of the cursor's own second counts as new rather than missed.
        if (strict ? entry.at < Math.floor(after / 1000) * 1000 : entry.at < after - MAIL_OVERLAP_MS)
          continue;
        if (!this.fromHub(entry.from)) items.push(mailItem(account, entry));
      }
      return { items, at: Math.min(newest, now) };
    });
  }
}

function mailItem(account: AccountRow, entry: FetchedMail): TriggerItem {
  return {
    source: 'mail',
    service: account.connectorId,
    account: account.name,
    id: entry.id,
    ...(entry.from ? { from: entry.from } : {}),
    ...(entry.subject ? { subject: entry.subject } : {}),
    text: entry.snippet ?? '',
    ...(entry.bulk ? { bulk: true } : {}),
    at: new Date(entry.at).toISOString(),
  };
}

/** A message as `mail.search` returned it, with its date parsed. */
interface FetchedMail {
  id: string;
  from?: string;
  subject?: string;
  snippet?: string;
  bulk?: boolean;
  at: number;
}

/** An event that started while the hub was not looking still counts for this long (a late pass). */
const CALENDAR_LATE_MS = 5 * 60_000;
const CALENDAR_PAGE = 100;

/** Where a trigger stands on a calendar: when it last looked, and the upcoming events it already took. */
interface CalendarCursor {
  at: number;
  seen: string[];
}

const calendarCursor = (cursor: string, now: number): CalendarCursor => {
  try {
    const parsed = JSON.parse(cursor) as { at?: unknown; seen?: unknown };
    const at = typeof parsed.at === 'string' ? Date.parse(parsed.at) : Number.NaN;
    const seen = Array.isArray(parsed.seen) ? parsed.seen.filter((k) => typeof k === 'string') : [];
    return { at: Number.isNaN(at) ? now : Math.min(at, now), seen };
  } catch {
    return { at: now, seen: [] };
  }
};

/**
 * Events about to start in any calendar that implements `calendar.list_events` (Google Calendar,
 * Outlook, Calendly…). The feed of a calendar is "an event starts within N minutes" (each trigger
 * picks its N, see `minutes_before`): an event appears in it once, when its start comes within
 * reach. Events made or moved into that window later are found too, because every read looks at
 * the whole window again and the cursor remembers which of its events were already taken. All-day
 * events have no start time and are not part of the feed.
 */
export class CalendarSource implements EventSource {
  readonly source = 'calendar' as const;

  constructor(
    private readonly deps: {
      accounts: AccountService;
      connectors: ConnectorResolver;
      logger: Logger;
    },
  ) {}

  accounts(workspaceId: string): Promise<AccountRow[]> {
    return readable(this.deps.accounts, this, workspaceId);
  }

  async reads(account: AccountRow): Promise<boolean> {
    return (await capabilityAction(this.deps.connectors, account, 'calendar.list_events')) !== undefined;
  }

  async start(): Promise<string> {
    return JSON.stringify({ at: new Date().toISOString(), seen: [] });
  }

  /** What starts in the next day, soonest first (there is nothing to try a trigger on in the past). */
  async recent(account: AccountRow, signal: AbortSignal): Promise<TriggerItem[]> {
    const now = Date.now();
    const events = await this.fetch(account, now, now + RECENT_HOURS * 3_600_000, signal);
    return events.slice(0, RECENT_ITEMS).map((event) => this.item(account, event));
  }

  async read(
    account: AccountRow,
    cursor: string,
    signal: AbortSignal,
    options: ReadOptions = {},
  ): Promise<ReadResult> {
    const [result] = await this.readMany(account, [{ cursor, options }], signal);
    return result ?? { items: [], cursor };
  }

  /** One fetch of the calendar for every trigger on it: the widest window, then each takes its own. */
  async readMany(account: AccountRow, requests: ReadRequest[], signal: AbortSignal): Promise<ReadResult[]> {
    if (requests.length === 0) return [];
    const now = Date.now();
    const windows = requests.map(({ cursor, options }) => {
      const { at, seen } = calendarCursor(cursor, now);
      return {
        seen: new Set(seen),
        after: Math.max(at, now - CALENDAR_LATE_MS),
        until: now + (options?.minutesBefore ?? DEFAULT_MINUTES_BEFORE) * 60_000,
      };
    });
    const events = await this.fetch(
      account,
      Math.min(...windows.map((w) => w.after)),
      Math.max(...windows.map((w) => w.until)),
      signal,
    );
    return windows.map(({ seen, after, until }) => {
      const within = events.filter((e) => e.at > after && e.at <= until);
      return {
        items: within.filter((e) => !seen.has(e.key)).map((e) => this.item(account, e)),
        // Events that have started fall out of the next window by their time; the rest by name.
        cursor: JSON.stringify({
          at: new Date(now).toISOString(),
          seen: within.filter((e) => e.at > now).map((e) => e.key),
        }),
      };
    });
  }

  /** Timed events that start in (after, until], soonest first. */
  private async fetch(
    account: AccountRow,
    after: number,
    until: number,
    signal: AbortSignal,
  ): Promise<FetchedEvent[]> {
    const found = await capabilityAction(this.deps.connectors, account, 'calendar.list_events');
    if (!found) return [];
    const ctx = await this.deps.accounts.buildContext(found.connector as ConnectorDefinition, account, {
      signal,
      logger: this.deps.logger.child({ connector: account.connectorId, account: account.id }),
    });
    const canonical = {
      from: new Date(after).toISOString(),
      to: new Date(until).toISOString(),
      limit: CALENDAR_PAGE,
    };
    const input = found.binding.mapInput ? found.binding.mapInput(canonical) : canonical;
    const raw = await found.action.run(found.action.input.parse(input), ctx);
    const output = found.binding.mapOutput ? found.binding.mapOutput(raw, canonical) : raw;
    const capability = getCapability('calendar.list_events');
    const events: FetchedEvent[] = [];
    for (const entry of (listOf(output)?.items ?? []) as Array<Record<string, unknown>>) {
      const parsed = capability?.output.safeParse(entry);
      if (!parsed?.success) continue;
      const event = parsed.data as Omit<FetchedEvent, 'at' | 'key'>;
      const at = Date.parse(event.start);
      // A calendar answers with everything that overlaps the range: keep what starts inside it.
      if (event.all_day || Number.isNaN(at) || at <= after || at > until) continue;
      events.push({ ...event, at, key: `${event.id}@${at}` });
    }
    return events.sort((a, b) => a.at - b.at);
  }

  private item(account: AccountRow, event: FetchedEvent): TriggerItem {
    return {
      source: 'calendar',
      service: account.connectorId,
      account: account.name,
      id: event.id,
      subject: event.title,
      text: [`Starts ${event.start}`, event.location, event.attendees?.join(', ')]
        .filter(Boolean)
        .join(' · '),
      at: new Date(event.at).toISOString(),
    };
  }
}

/** An event as `calendar.list_events` returned it, with its start parsed. */
interface FetchedEvent {
  id: string;
  title: string;
  start: string;
  all_day?: boolean;
  location?: string;
  attendees?: string[];
  at: number;
  /** The event at this start: an event moved to another time is a new one for the feed. */
  key: string;
}
