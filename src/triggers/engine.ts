import type { ConnectorResolver } from '../connectors/registry.js';
import { ConnectorError, connectorText, type FetchLike } from '../connectors/sdk.js';
import type { AccountRow, AccountService } from '../core/accounts.js';
import type { OwnerNotifier } from '../core/owner-notices.js';
import type { Principal } from '../core/principal.js';
import type { ArgumentLimits, TriggerSource } from '../db/schema.js';
import type { ToolCallResult } from '../hub/result.js';
import { mapLimit } from '../lib/concurrency.js';
import type { Logger } from '../logger.js';
import { VISIBILITY_LAG_MS } from '../messaging/store.js';
import type { AiClientService } from '../security/clients.js';
import { type AgentHub, runAgent } from './ai/agent.js';
import { AI_PROVIDERS, AiProviderError } from './ai/providers.js';
import type { AiKeyStore } from './ai-keys.js';
import { clip, matchesFilter, renderArgs } from './match.js';
import { type EventSource, type ReadOptions, triggerWatchable } from './sources.js';
import { counterpartOf, type TriggerItem } from './spec.js';
import type { EventResult, EventVerdict, Trigger, TriggerEvent, TriggerStore } from './store.js';

/** Runs of one trigger for one other side in a short window before loop protection steps in. */
export const LOOP_RUNS = 5;
export const LOOP_WINDOW_MS = 10 * 60_000;
/** Accounts one pass reads at a time (a mailbox read is a request to the service). */
const SCAN_CONCURRENCY = 8;
/**
 * Mailboxes and calendars read at a time: each read is mostly a wait on the service (a fraction of
 * a second), so more at once keeps a 30-second pass short with thousands of mailboxes.
 */
const POLL_CONCURRENCY = 16;
/** A polled account whose read failed waits this long before the next try, doubling up to the max. */
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 15 * 60_000;
/** A run not taken by any runner for this long is handed to the queue again (its job was lost). */
const REDISPATCH_AFTER_MS = 15 * 60_000;
/** …and after this long it is given up. */
const GIVE_UP_AFTER_MS = 24 * 3_600_000;
/** Runs started in place (no job queue) at a time; the rest wait for the recovery pass. */
const LOCAL_RUNS = 4;
/** How often a test run is checked for its outcome. */
const TEST_POLL_MS = 500;
/** How long one run may take (an AI wake with a few tool calls). */
export const RUN_TIMEOUT_MS = 120_000;
/** A run still not over this long after it started was left by a process that stopped. */
const INTERRUPTED_AFTER_MS = RUN_TIMEOUT_MS + 60_000;

/**
 * A run was stopped by a shutdown before it did anything: the event is free again and the job
 * queue should try it once more (in the next process).
 */
export class RunInterrupted extends Error {
  constructor() {
    super('Trigger run interrupted before it acted');
    this.name = 'RunInterrupted';
  }
}
/** What the event says when a call that waited for the user's OK did not go through. */
const CONFIRMATION_OUTCOMES: Record<string, string> = {
  denied: 'You declined the action',
  cancelled: 'You cancelled the action',
  expired: 'The confirmation was not answered in time',
  failed: 'The action failed after you confirmed it',
};
/** Identity of the AI app every trigger of a workspace acts as (one entry in the AI apps list). */
export const AUTOMATION_CLIENT = {
  matchKey: 'automation:triggers',
  name: 'Triggers',
  kind: 'automation',
} as const;

/** What trying a trigger on an item that already arrived found (see {@link TriggerEngine.test}). */
export interface TriggerTest {
  /** Items of the last day it looked at. */
  looked: number;
  item?: TriggerItem;
  matched: boolean;
  /** Whether the action ran (an event was recorded). */
  ran: boolean;
  /** The run's event: still `running` when the wait ran out. */
  event?: TriggerEvent;
}

export interface TriggerEngineDeps {
  store: TriggerStore;
  keys: AiKeyStore;
  sources: EventSource[];
  hub: AgentHub;
  accounts: AccountService;
  connectors: ConnectorResolver;
  aiClients: AiClientService;
  notifier: OwnerNotifier;
  /** Outbound network for the AI providers (the hub's network policy). */
  fetch: FetchLike;
  /**
   * Hands a run to the job queue; without it (a process without jobs) runs happen in place. The
   * queue shares its workers fairly between workspaces and drops a repeated hand-over of the same
   * event within the hour.
   */
  enqueue?: (eventId: string, workspaceId: string) => Promise<boolean>;
  /** Where the user manages triggers, for notices. */
  pageUrl: string;
  /** Whether an admin turned the service off for now (`KillSwitches.paused`): background reads wait. */
  paused?: (connectorId: string) => Promise<boolean>;
  logger: Logger;
  onError?: (error: unknown, context: Record<string, string | number | boolean | undefined>) => void;
}

/**
 * The trigger engine: reads new events from the sources, matches them against the user's rules and
 * runs what the rules say. Matching is free (the hub does it, no AI); only an `ai` action spends
 * tokens, on the user's own key. Every action that touches a service runs through the hub as the
 * trigger's own principal, so access rules, confirmations, limits and the audit log apply as for any
 * AI app. Daily limits the user picks and loop protection keep a runaway rule from costing money.
 */
/** How long after a new-message notification the read starts: just past the store's visibility lag. */
const INBOUND_DELAY_MS = VISIBILITY_LAG_MS + 200;

/** What a trigger's filter asks of the read itself (the rest of the filter is matched afterwards). */
function readOptionsOf(trigger: Trigger): ReadOptions {
  const { spam, minutes_before: minutesBefore } = trigger.spec.filter;
  return { ...(spam ? { spam: true } : {}), ...(minutesBefore !== undefined ? { minutesBefore } : {}) };
}

export class TriggerEngine {
  private readonly clients = new Map<string, string>();
  /** Accounts with a read scheduled after a notification (see {@link onInbound}). */
  private readonly inbound = new Map<string, { again: boolean; done: Promise<void> }>();
  /** Per source: when this process last read each account (see {@link scanAll}). */
  private readonly scanned = new Map<TriggerSource, Map<string, number>>();
  /** Shared reads in flight, by source and account (see {@link scanAccount}). */
  private readonly reading = new Set<string>();
  /** Per source: where the last two catch-up passes stood (see {@link scanAll}, `changedOnly`). */
  private readonly marks = new Map<TriggerSource, { previous?: string; last?: string }>();
  /** Accounts whose read failed in a catch-up pass: read again in the next one. */
  private readonly retry = new Map<TriggerSource, Set<string>>();
  /** Polled accounts whose reads keep failing (by `source:account`): not read before `until`. */
  private readonly backoff = new Map<string, { failures: number; until: number }>();
  /** Runs in flight that were started in place (see {@link dispatch}). */
  private localRuns = 0;

  constructor(private readonly deps: TriggerEngineDeps) {}

  private source(source: TriggerSource): EventSource {
    const found = this.deps.sources.find((s) => s.source === source);
    if (!found) throw new Error(`No event source "${source}"`);
    return found;
  }

  // --- Reading events ----------------------------------------------------------

  /**
   * A message arrived for the account (in-process or via Postgres NOTIFY). Never throws. The store
   * shows a new message only after a short lag, so the read waits for it; notifications that come
   * in meanwhile join the same read, plus one more round so the latest message is visible too.
   * Resolves when the reads are done.
   */
  onInbound(accountId: string): Promise<void> {
    const waiting = this.inbound.get(accountId);
    if (waiting) {
      waiting.again = true;
      return waiting.done;
    }
    const state: { again: boolean; done: Promise<void> } = { again: false, done: Promise.resolve() };
    state.done = (async () => {
      do {
        state.again = false;
        await new Promise((resolve) => setTimeout(resolve, INBOUND_DELAY_MS));
        await this.readInbound(accountId);
      } while (state.again);
      this.inbound.delete(accountId);
    })();
    this.inbound.set(accountId, state);
    return state.done;
  }

  private async readInbound(accountId: string): Promise<void> {
    try {
      const found = await this.deps.accounts.byId(accountId);
      const [row] = found ? await triggerWatchable(this.deps.accounts, [found]) : [];
      if (!row) return;
      const active = await this.deps.store.active('message', row.workspaceId);
      for (const trigger of active.filter((t) => this.watches(t, row))) await this.scan(trigger, row);
    } catch (error) {
      this.deps.onError?.(error, { source: 'trigger', step: 'inbound' });
    }
  }

  /**
   * Reads every active trigger of a source (the job backstop and mail polling). In the background
   * (`background: true`) accounts sealed in their owner's vault are skipped: only a request of the
   * owner can open them, which `manyplug_check_triggers` does for its own workspace.
   *
   * Built for many accounts: the work list costs two queries however many workspaces there are, a
   * few accounts are read at a time, the ones read longest ago first, so when a pass runs out of
   * time (`signal`) the next one starts with what this one left, and a mailbox is fetched once
   * however many triggers watch it.
   *
   * `changedOnly` is for the regular catch-up of a source that can tell where something arrived
   * (`EventSource.changes`): after the first pass of the process, only accounts that got something
   * since the pass before last are read, plus those whose read failed. New items normally reach
   * their triggers through notifications, so this pass finds nothing; it should cost nothing too.
   */
  async scanAll(
    source: TriggerSource,
    options: { workspaceId?: string; background: boolean; signal?: AbortSignal; changedOnly?: boolean },
  ) {
    const reader = this.source(source);
    const active = await this.deps.store.active(source, options.workspaceId);
    const byWorkspace = new Map<string, Trigger[]>();
    for (const t of active) byWorkspace.set(t.workspaceId, [...(byWorkspace.get(t.workspaceId) ?? []), t]);

    // Which accounts to look at: all of them, or only those the source says got something.
    let only: Set<string> | undefined;
    let mark: string | undefined;
    const marks = this.marks.get(source) ?? {};
    if (options.changedOnly && reader.changes && !options.workspaceId) {
      const changes = await reader.changes(marks.previous);
      mark = changes.mark;
      if (changes.accountIds) only = new Set([...changes.accountIds, ...(this.retry.get(source) ?? [])]);
    }
    const failed = new Set<string>();

    const rows = await triggerWatchable(
      this.deps.accounts,
      only
        ? await this.deps.accounts.byIds([...only])
        : await this.deps.accounts.listMany([...byWorkspace.keys()]),
    );
    const work: Array<{ account: AccountRow; triggers: Trigger[] }> = [];
    // A read of a mailbox or calendar is a request to its service (`readMany`). In the background,
    // one whose sign-in is broken waits for its owner to sign in again (or for the health check to
    // find it working), and one whose reads keep failing is read less and less often.
    const polled = reader.readMany !== undefined;
    const now = Date.now();
    for (const account of rows) {
      if (!account.enabled || !(await reader.reads(account))) continue;
      if (options.background && this.deps.accounts.sealed(account)) continue;
      // An admin turned the service off (docs/OPERATIONS.md, «Аварии»): nothing is asked of it.
      if (options.background && (await this.deps.paused?.(account.connectorId))) continue;
      if (options.background && polled) {
        if (account.status === 'needs_reauth') continue;
        if ((this.backoff.get(`${source}:${account.id}`)?.until ?? 0) > now) continue;
      }
      const triggers = (byWorkspace.get(account.workspaceId) ?? []).filter((t) => this.watches(t, account));
      if (triggers.length) work.push({ account, triggers });
    }
    const scanned = this.scannedAt(source, work, only !== undefined);
    work.sort((a, b) => (scanned.get(a.account.id) ?? 0) - (scanned.get(b.account.id) ?? 0));
    let complete = true;
    await mapLimit(work, polled ? POLL_CONCURRENCY : SCAN_CONCURRENCY, async ({ account, triggers }) => {
      if (options.signal?.aborted) {
        complete = false;
        failed.add(account.id);
        return;
      }
      scanned.set(account.id, Date.now());
      const key = `${source}:${account.id}`;
      try {
        await this.scanAccount(triggers, account, options.signal);
        this.backoff.delete(key);
      } catch (error) {
        failed.add(account.id);
        if (polled) this.backOff(key, error);
        await this.readFailed(error, { step: 'scan', service: account.connectorId, account: account.id });
      }
    });
    if (options.changedOnly && mark !== undefined) {
      // A full pass that ran out of time has not looked everywhere: the next one is full again.
      if (only || complete) this.marks.set(source, { previous: marks.last ?? mark, last: mark });
      this.retry.set(source, only || complete ? failed : new Set());
    }
  }

  /** When each account of a source was last read by this process; accounts no longer watched go. */
  private scannedAt(
    source: TriggerSource,
    work: Array<{ account: AccountRow }>,
    partial: boolean,
  ): Map<string, number> {
    const previous = this.scanned.get(source);
    // A pass over only some accounts says nothing about which ones are still watched.
    if (partial && previous) return previous;
    const current = new Map<string, number>();
    for (const { account } of work) {
      const at = previous?.get(account.id);
      if (at !== undefined) current.set(account.id, at);
    }
    this.scanned.set(source, current);
    return current;
  }

  /** Reads one account for the triggers watching it: one shared fetch where the source offers it. */
  private async scanAccount(triggers: Trigger[], account: AccountRow, signal?: AbortSignal): Promise<void> {
    const source = this.source(triggers[0]!.source);
    if (!source.readMany) {
      let failure: unknown;
      for (const trigger of triggers) {
        await this.scan(trigger, account, signal).catch((error) => {
          failure ??= error;
        });
      }
      // One trigger's failure does not stop the others; the caller reports it and reads again later.
      if (failure) throw failure;
      return;
    }
    // The fetch is a request to the service (seconds): no database lock or connection is held
    // across it. One read of an account at a time in this process; a read by another process only
    // repeats the fetch, and the unique event key keeps a repeat from firing twice.
    const key = `${source.source}:${account.id}`;
    if (this.reading.has(key)) return;
    this.reading.add(key);
    try {
      const { store } = this.deps;
      const requests = [];
      for (const trigger of triggers) {
        // An account connected after the trigger was made starts where its feed is now.
        const cursor = (await store.cursor(trigger.id, account.id)) ?? (await source.start(account));
        requests.push({ cursor, options: readOptionsOf(trigger) });
      }
      const pages = await source.readMany(account, requests, signal ?? AbortSignal.timeout(30_000));
      for (const [index, trigger] of triggers.entries()) {
        const page = pages[index];
        if (!page) continue;
        for (const item of page.items) {
          if (matchesFilter(trigger.spec.filter, item)) await this.handle(trigger, account, item);
        }
        if (page.cursor !== requests[index]!.cursor)
          await store.setCursor(trigger.id, account.id, page.cursor);
      }
    } finally {
      this.reading.delete(key);
    }
  }

  /** Accounts of the workspace a source reads. */
  sourceAccounts(source: TriggerSource, workspaceId: string): Promise<AccountRow[]> {
    return this.source(source).accounts(workspaceId);
  }

  /**
   * Why the hub cannot read an account a trigger watches on its own, between its owner's requests,
   * if it cannot (what the dashboard and `manyplug_list_triggers` tell the user): the sign-in stopped
   * working, or the account is sealed in its owner's vault, so only the owner's own request (the AI
   * app's check) reads it. A `check` trigger is read that way anyway. Matches what {@link scanAll}
   * skips in the background.
   */
  unreadable(trigger: Trigger, account: AccountRow): 'reauth' | 'sealed' | undefined {
    if (account.status === 'needs_reauth') return 'reauth';
    if (trigger.spec.action.kind !== 'check' && this.deps.accounts.sealed(account)) return 'sealed';
    return undefined;
  }

  /** Whether a trigger listens to this account. */
  watches(trigger: Trigger, account: AccountRow): boolean {
    if (!account.enabled) return false;
    if (trigger.connectorId && trigger.connectorId !== account.connectorId) return false;
    return trigger.accountIds.length === 0 || trigger.accountIds.includes(account.id);
  }

  /** Starts the cursors of a new (or changed) trigger at the current end of every feed it watches. */
  async prime(trigger: Trigger): Promise<void> {
    const source = this.source(trigger.source);
    for (const account of await source.accounts(trigger.workspaceId)) {
      if (!this.watches(trigger, account)) continue;
      if (!(await this.deps.store.cursor(trigger.id, account.id)))
        await this.deps.store.setCursor(trigger.id, account.id, await source.start(account));
    }
  }

  private async scan(trigger: Trigger, account: AccountRow, signal?: AbortSignal): Promise<void> {
    const source = this.source(trigger.source);
    await this.deps.store.exclusive(trigger.id, account.id, async () => {
      // An account connected after the trigger was made starts where its feed is now.
      const cursor = (await this.deps.store.cursor(trigger.id, account.id)) ?? (await source.start(account));
      const page = await source.read(
        account,
        cursor,
        signal ?? AbortSignal.timeout(30_000),
        readOptionsOf(trigger),
      );
      for (const item of page.items) {
        if (matchesFilter(trigger.spec.filter, item)) await this.handle(trigger, account, item);
      }
      if (page.cursor !== cursor) await this.deps.store.setCursor(trigger.id, account.id, page.cursor);
    });
  }

  // --- Deciding what to do with a match --------------------------------------------

  /**
   * Records a matched item and starts its action; returns the event's id (none for a repeat). A
   * test run (`test`) has its own key, so an item already handled can be tried again.
   */
  private async handle(
    trigger: Trigger,
    account: AccountRow,
    item: TriggerItem,
    options: { test?: boolean } = {},
  ): Promise<string | undefined> {
    const { store } = this.deps;
    const action = trigger.spec.action;
    const key = `${item.service}:${item.account}|${item.id}`;
    const base = {
      trigger,
      accountId: account.id,
      item,
      eventKey: await store.hash(options.test ? `test:${crypto.randomUUID()}:${key}` : key),
      counterpartKey: await store.hash(counterpartOf(item)),
    };
    const aiKey =
      action.kind === 'ai' && trigger.aiKeyId
        ? await this.deps.keys.get(trigger.workspaceId, trigger.aiKeyId).catch(() => undefined)
        : undefined;
    const skip = (skipped: NonNullable<EventResult['skipped']>, aiKeyId?: string): EventVerdict => ({
      status: 'skipped',
      result: { skipped },
      ...(aiKeyId ? { aiKeyId } : {}),
    });
    // What the limits say is decided under the trigger's lock, counted with what was recorded a
    // moment ago by a read running alongside (see `TriggerStore.recordGated`).
    let tell: 'limit' | 'ai_limit' | undefined;
    const event = await store.recordGated(base, async (counts) => {
      // The user's daily limit: the trigger stops and the user is told once.
      if (trigger.dailyRuns !== null && (await counts.runsToday()) >= trigger.dailyRuns) {
        tell = 'limit';
        return skip('limit');
      }
      // Loop protection: an auto-reply ping-pong (or a flood from one sender) stops here. Collecting
      // events for the AI's next check costs nothing, so it is not limited this way.
      if (
        action.kind !== 'check' &&
        (await counts.recentFrom(new Date(Date.now() - LOOP_WINDOW_MS))) >= LOOP_RUNS
      )
        return skip('loop');
      if (action.kind === 'ai') {
        if (!aiKey) return skip('no_key');
        if (aiKey.dailyRuns !== null && (await counts.keyRunsToday(aiKey.id)) >= aiKey.dailyRuns) {
          // Told once a day: the first skipped run of the day is the moment the limit was reached.
          if ((await counts.keySkippedToday(aiKey.id)) === 0) tell = 'ai_limit';
          return skip('ai_limit', aiKey.id);
        }
        return { status: 'running', aiKeyId: aiKey.id };
      }
      return { status: action.kind === 'check' ? 'new' : 'running' };
    });
    // A test run reports the limit; only real events stop the trigger.
    if (tell === 'limit' && !options.test && (await store.pause(trigger.id, 'limit'))) {
      await this.notify(trigger, {
        kind: 'trigger_paused',
        trigger: trigger.name,
        reason: 'limit',
        limit: trigger.dailyRuns ?? 0,
        url: this.deps.pageUrl,
      });
    }
    if (tell === 'ai_limit' && event && aiKey?.dailyRuns != null) {
      await this.notify(trigger, {
        kind: 'trigger_paused',
        trigger: trigger.name,
        reason: 'ai_limit',
        limit: aiKey.dailyRuns,
        url: this.aiPageUrl(),
      });
    }
    if (!event || event.status === 'skipped') return event?.id;
    if (action.kind !== 'check') await this.dispatch(event.id, trigger.workspaceId);
    return event.id;
  }

  // --- Trying a trigger on a real item -----------------------------------------------

  /**
   * Tries a trigger on an item that already arrived (the newest match of the last day, or the one
   * with `itemId`): says whether the filter matches and, unless `run` is false, runs the action as
   * a real event would (same limits and checks) and waits for the outcome. `force` runs it on an
   * item the filter does not match. Reads the accounts in this request, so sealed ones work too.
   */
  async test(
    trigger: Trigger,
    options: { itemId?: string; run: boolean; force: boolean; signal: AbortSignal },
  ): Promise<TriggerTest> {
    const source = this.source(trigger.source);
    const readOptions = readOptionsOf(trigger);
    const found: Array<{ account: AccountRow; item: TriggerItem }> = [];
    for (const account of await source.accounts(trigger.workspaceId)) {
      if (!this.watches(trigger, account) || options.signal.aborted) continue;
      const items = await source.recent(account, options.signal, readOptions).catch(async (error) => {
        await this.readFailed(error, { step: 'test', service: account.connectorId, account: account.id });
        return [];
      });
      for (const item of items) found.push({ account, item });
    }
    // Nearest to now first: the newest message or email, the next calendar event.
    const now = Date.now();
    const distance = (item: TriggerItem) => Math.abs(Date.parse(item.at) - now);
    found.sort((a, b) => distance(a.item) - distance(b.item));
    const pick = options.itemId
      ? found.find((f) => f.item.id === options.itemId)
      : (found.find((f) => matchesFilter(trigger.spec.filter, f.item)) ?? found[0]);
    if (!pick) return { looked: found.length, matched: false, ran: false };
    const matched = matchesFilter(trigger.spec.filter, pick.item);
    const base = { looked: found.length, item: pick.item, matched };
    if (!options.run || (!matched && !options.force)) return { ...base, ran: false };
    const eventId = await this.handle(trigger, pick.account, pick.item, { test: true });
    const event = eventId ? await this.settled(eventId, options.signal) : undefined;
    return { ...base, ran: true, ...(event ? { event } : {}) };
  }

  /** Waits (polling, bounded by the signal) until a run is over and returns the event. */
  private async settled(eventId: string, signal: AbortSignal): Promise<TriggerEvent | undefined> {
    for (;;) {
      const event = await this.deps.store.getEvent(eventId);
      if (event?.status !== 'running' || signal.aborted) return event;
      await new Promise((resolve) => setTimeout(resolve, TEST_POLL_MS));
    }
  }

  private async dispatch(eventId: string, workspaceId: string): Promise<void> {
    if (this.deps.enqueue && (await this.deps.enqueue(eventId, workspaceId).catch(() => false))) return;
    // No job queue in this process: run here, after the scan that found it. Only a few at a time:
    // a burst waits as `running` events and the recovery pass hands them over again.
    if (this.localRuns >= LOCAL_RUNS) return;
    this.localRuns += 1;
    void this.run(eventId)
      .catch(() => {})
      .finally(() => {
        this.localRuns -= 1;
      });
  }

  // --- Running actions -------------------------------------------------------------

  /**
   * Runs the action of one event (the `triggers.run` job), exactly once: the event is taken first,
   * and a second runner (a job retried after its process stopped, a job delivered twice) leaves it
   * alone, because the action may already have sent something.
   *
   * `stop` is the process shutting down. A run that has not acted yet gives the event back and
   * throws {@link RunInterrupted}, so the queue runs it again in the next process; one that has
   * acted gets to finish. Nothing else is thrown.
   */
  async run(eventId: string, stop?: AbortSignal): Promise<void> {
    const { store } = this.deps;
    const event = await store.getEvent(eventId);
    if (event?.status !== 'running') return;
    if (!event.item) {
      // The account's key cannot be opened here (sealed in its owner's vault): nothing can run.
      await store.setStatus(eventId, 'failed', { from: 'running' });
      return;
    }
    if (!(await store.claim(eventId))) return;
    const trigger = await store.get(event.workspaceId, event.triggerId).catch(() => undefined);
    if (!trigger) {
      await store.setStatus(eventId, 'failed', { from: 'running' });
      return;
    }
    const finish = (status: TriggerEvent['status'], result: EventResult, tokens?: number) =>
      store.setStatus(eventId, status, {
        from: 'running',
        result,
        ...(tokens !== undefined ? { tokens } : {}),
      });
    // Whether the run has started something outside (a tool call, a notice): from then on it is
    // neither stopped by a shutdown nor safe to repeat.
    let acted = false;
    const control = new AbortController();
    const timer = setTimeout(
      () => control.abort(new DOMException('The run took too long', 'TimeoutError')),
      RUN_TIMEOUT_MS,
    );
    const onStop = () => {
      if (!acted) control.abort(new RunInterrupted());
    };
    if (stop?.aborted) onStop();
    else stop?.addEventListener('abort', onStop, { once: true });
    const interrupted = () => !acted && stop?.aborted === true;
    const signal = control.signal;
    const hub: AgentHub = {
      getCatalog: (principal) => this.deps.hub.getCatalog(principal),
      callTool: (principal, catalog, tool, args, options) => {
        acted = true;
        return this.deps.hub.callTool(principal, catalog, tool, args, options);
      },
    };
    try {
      const action = trigger.spec.action;
      if (interrupted()) throw new RunInterrupted();
      switch (action.kind) {
        case 'check':
          await store.setStatus(eventId, 'new', { from: 'running' });
          return;
        case 'notify': {
          acted = true;
          const delivery = await this.notifyFired(trigger, event.item, null);
          await finish(delivery === 'failed' ? 'failed' : 'done', {
            summary: delivery === 'no_channel' ? 'no_channel' : 'notified',
          });
          return;
        }
        case 'tool': {
          const principal = await this.principal(trigger, event.id, [action.tool], false);
          const catalog = await hub.getCatalog(principal);
          const args = renderArgs(action.args, event.item, trigger.name) as Record<string, unknown>;
          const result = await hub.callTool(principal, catalog, action.tool, args, { signal });
          const awaiting = awaitingConfirmation(result);
          await finish(awaiting ? 'awaiting_confirmation' : result.isError ? 'failed' : 'done', {
            calls: [{ tool: action.tool, ok: !result.isError && !awaiting }],
            ...(result.isError
              ? { error: clip(textOf(result), 300) }
              : { summary: clip(textOf(result), 300) }),
          });
          return;
        }
        case 'ai': {
          const opened = trigger.aiKeyId ? await this.deps.keys.open(trigger.aiKeyId) : undefined;
          const provider = opened ? AI_PROVIDERS[opened.row.provider] : undefined;
          if (!opened || !provider) {
            await finish('failed', { skipped: 'no_key' });
            return;
          }
          const principal = await this.principal(
            trigger,
            event.id,
            action.tools,
            action.confirmRisky,
            action.allow,
          );
          try {
            const outcome = await runAgent(
              {
                provider,
                key: opened.key,
                model: opened.row.model,
                principal,
                instructions: action.instructions,
                item: event.item,
                trigger: trigger.name,
                signal,
              },
              hub,
              this.deps.fetch,
            );
            await this.deps.keys.recordUse(opened.row.id, null);
            const summary = clip(outcome.text, 600) || undefined;
            await finish(
              outcome.awaiting ? 'awaiting_confirmation' : 'done',
              { ...(summary ? { summary } : {}), calls: outcome.calls },
              outcome.tokens,
            );
            if (action.notify && (summary || outcome.awaiting))
              await this.notifyFired(trigger, event.item, summary ?? null);
          } catch (error) {
            if (interrupted()) throw error;
            const message = error instanceof AiProviderError ? error.message : 'The AI could not be reached';
            // A refused key (revoked, wrong) is the owner's to fix: told once a day, however many
            // runs find it. Runs keep trying it, so a key that works again needs nothing from them.
            if (error instanceof AiProviderError && error.keyProblem) {
              if (await this.deps.keys.recordRejected(opened.row.id, message))
                await this.notify(trigger, {
                  kind: 'ai_key_rejected',
                  provider: provider.name,
                  key: opened.row.label,
                  trigger: trigger.name,
                  reason: message,
                  url: this.aiPageUrl(),
                });
            } else await this.deps.keys.recordUse(opened.row.id, message);
            if (!(error instanceof AiProviderError)) throw error;
            await finish('failed', { error: message });
          }
          return;
        }
      }
    } catch (error) {
      if (interrupted()) {
        await store.release(eventId);
        throw new RunInterrupted();
      }
      this.deps.onError?.(error, { source: 'trigger', step: 'run', action: trigger.spec.action.kind });
      await finish('failed', { error: 'Internal error' }).catch(() => {});
    } finally {
      clearTimeout(timer);
      stop?.removeEventListener('abort', onStop);
    }
  }

  /**
   * A call the trigger made waited for the user's OK and has now ended (see
   * `PendingCallService.onSettled`): the event leaves "waiting for confirmation" and shows how it
   * went. Never throws.
   */
  async confirmationSettled(eventId: string, tool: string, outcome: string): Promise<void> {
    const text = CONFIRMATION_OUTCOMES[outcome];
    if (!(outcome === 'succeeded' || text)) return;
    try {
      const { store } = this.deps;
      const event = await store.getEvent(eventId);
      if (event?.status !== 'awaiting_confirmation') return;
      const ok = outcome === 'succeeded';
      const status = ok ? 'done' : 'failed';
      // Without the account's key (a sealed account outside its vault) only the status changes.
      if (!event.item) {
        await store.setStatus(eventId, status, { from: 'awaiting_confirmation' });
        return;
      }
      const calls = event.result.calls?.map((call) => (call.tool === tool ? { ...call, ok } : call));
      await store.setStatus(eventId, status, {
        from: 'awaiting_confirmation',
        result: { ...event.result, ...(calls ? { calls } : {}), ...(ok ? {} : { error: text }) },
      });
    } catch (error) {
      this.deps.onError?.(error, { source: 'trigger', step: 'confirmation' });
    }
  }

  /**
   * Reading a source failed. The service's own failure (an outage, a 5xx, an expired sign-in: a
   * `ConnectorError`) is not a hub bug: the account is read again on the next pass and account
   * health reports a broken sign-in, so it is a warning, not an error group. Anything else is ours.
   */
  private async readFailed(
    error: unknown,
    context: { step: string; service: string; account: string },
  ): Promise<void> {
    if (error instanceof ConnectorError) {
      this.deps.logger.warn(
        { ...context, kind: error.kind, reason: error.message.slice(0, 200) },
        'trigger source read failed; retried on the next pass',
      );
      // The sign-in stopped working (a revoked grant, a changed password): say so where the user
      // looks (the account's status, the reconnect notice), as a tool call that hit it would.
      if (error.kind === 'auth')
        await this.deps.accounts.markStatus(context.account, 'needs_reauth', error.message).catch(() => {});
      return;
    }
    this.deps.onError?.(error, { source: 'trigger', step: context.step, service: context.service });
  }

  /**
   * A polled account's read failed: one failure (a blip) is tried again on the next pass; after two
   * in a row the next try waits a minute, then two, four… up to 15 minutes, and never less than
   * the service asked (Retry-After). A read that works again resets it.
   */
  private backOff(key: string, error: unknown): void {
    const failures = (this.backoff.get(key)?.failures ?? 0) + 1;
    const retryAfter = error instanceof ConnectorError ? (error.options.retryAfterSeconds ?? 0) * 1000 : 0;
    const growing = failures < 2 ? 0 : Math.min(BACKOFF_BASE_MS * 2 ** (failures - 2), BACKOFF_MAX_MS);
    const wait = Math.max(growing, retryAfter);
    this.backoff.set(key, { failures, until: Date.now() + wait });
  }

  /**
   * Settles runs that did not end by themselves (the `triggers.scan` job):
   *
   * - taken by a runner whose process stopped: failed, not repeated (it may have acted);
   * - never taken, because the hand-over to the queue was lost or the process ran them in place
   *   and was busy: handed over again (the queue drops a repeat within the hour, so a long queue
   *   is not flooded), and given up after a day.
   *
   * A run that only waits in a long queue is left alone: it is not late, the queue is.
   */
  async recover(now = Date.now()): Promise<void> {
    const { store } = this.deps;
    for (const id of await store.interrupted(new Date(now - INTERRUPTED_AFTER_MS))) {
      await store.setStatus(id, 'failed', { from: 'running', result: { error: 'Interrupted by a restart' } });
    }
    for (const run of await store.waiting(new Date(now - REDISPATCH_AFTER_MS))) {
      if (run.createdAt.getTime() < now - GIVE_UP_AFTER_MS) {
        await store.setStatus(run.id, 'failed', { from: 'running' });
      } else await this.dispatch(run.id, run.workspaceId);
    }
  }

  /**
   * The principal a trigger acts as: the workspace's Triggers app, with only the rule's tools and
   * argument values. `confirmRisky: false` (a `tool` action, or an AI the user let act without
   * asking) makes the user's approval of the trigger stand in for the access rules' "ask first".
   */
  async principal(
    trigger: Pick<Trigger, 'id' | 'workspaceId' | 'userId'>,
    eventId: string,
    tools: string[],
    confirmRisky: boolean,
    allow?: ArgumentLimits,
  ): Promise<Principal> {
    let clientId = this.clients.get(trigger.workspaceId);
    if (!clientId) {
      clientId = (await this.deps.aiClients.ensure(trigger.workspaceId, { ...AUTOMATION_CLIENT })).id;
      this.clients.set(trigger.workspaceId, clientId);
    }
    return {
      kind: 'automation',
      userId: trigger.userId,
      workspaceId: trigger.workspaceId,
      scopes: ['mcp'],
      aiClientId: clientId,
      credentialId: trigger.id,
      automation: { triggerId: trigger.id, eventId, tools, confirmRisky, ...(allow ? { allow } : {}) },
    };
  }

  /** Where the user manages AI keys, for notices about them. */
  private aiPageUrl(): string {
    return this.deps.pageUrl.replace(/\/triggers$/, '/ai');
  }

  private async notifyFired(trigger: Trigger, item: TriggerItem, summary: string | null) {
    const connector = await this.deps.connectors.get(trigger.workspaceId, item.service);
    return this.notify(trigger, {
      kind: 'trigger_fired',
      trigger: trigger.name,
      service: connector ? connectorText(connector, 'en').name : item.service,
      account: item.account,
      from: item.from ?? null,
      title: item.subject ?? item.chatTitle ?? null,
      preview: clip(item.text, 400),
      summary,
      url: this.deps.pageUrl,
    });
  }

  private async notify(trigger: Trigger, notice: Parameters<OwnerNotifier['notify']>[1]) {
    try {
      return await this.deps.notifier.notify(trigger.userId, notice);
    } catch (error) {
      this.deps.logger.warn({ err: error }, 'trigger notice failed');
      return 'failed' as const;
    }
  }
}

function textOf(result: ToolCallResult): string {
  return result.content.map((b) => (b.type === 'text' ? b.text : '')).join(' ');
}

export function awaitingConfirmation(result: ToolCallResult): boolean {
  return (
    (result.structuredContent as { confirmation?: { status?: string } } | undefined)?.confirmation?.status ===
    'awaiting_confirmation'
  );
}
