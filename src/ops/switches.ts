import { eq, lte, sql } from 'drizzle-orm';
import { BRAND } from '../brand.js';
import type { RiskLevel } from '../connectors/sdk.js';
import type { Db } from '../db/client.js';
import type { DbListener } from '../db/listener.js';
import { killSwitches } from '../db/schema.js';
import { AppError } from '../lib/errors.js';

/**
 * Emergency switches: an admin turns a service, one of its actions, or every service off (or
 * read-only) for everyone at once, from the admin panel (System) or the CLI (`switches:*`).
 * For the incidents in docs/OPERATIONS.md («Аварии»): a connector that misbehaves or floods the
 * error tracker, a service revoking access, a messenger session in a ban loop, a security incident
 * where nothing should change until it is understood.
 *
 * What a switch stops:
 * - AI calls and trigger actions: the executor's `switch` stage refuses the unit before it is
 *   counted or reaches the service (`blocking`). The hub's own setup tools always run.
 * - Background work with the service, for `off` on a service or on everything (`paused`): trigger
 *   polling, messenger sessions, token refresh and the daily account check. Read-only leaves
 *   background reads on: they change nothing.
 *
 * Switches live in `kill_switches` (a few rows); every process keeps them in memory and drops the
 * copy on a NOTIFY, so a change reaches every instance and the gateway within a second.
 */

export type SwitchMode = 'off' | 'read_only';

export interface KillSwitch {
  key: string;
  connectorId: string | null;
  action: string | null;
  mode: SwitchMode;
  reason: string;
  setBy: string;
  createdAt: Date;
  expiresAt: Date | null;
}

export interface SwitchInput {
  /** Null or absent = every service. */
  connectorId?: string | null | undefined;
  /** Null or absent = every action of the service. */
  action?: string | null | undefined;
  mode: SwitchMode;
  reason: string;
  setBy: string;
  expiresAt?: Date | null | undefined;
}

/** Postgres NOTIFY channel: the switches changed (payload: the key). */
export const SWITCH_CHANNEL = 'kill_switches';

/** The key of what a switch covers: `*`, `<connector>` or `<connector>:<action>`. */
export function switchKey(connectorId?: string | null, action?: string | null): string {
  if (!connectorId) return '*';
  return action ? `${connectorId}:${action}` : connectorId;
}

const ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;

/**
 * Which switch, if any, stops a call: the most specific one wins (an action's, then its service's,
 * then the one on every service). Read-only lets through actions whose declared risk is `read`.
 * Pure, so the stage and the tests agree.
 */
export function blockingSwitch(
  switches: readonly KillSwitch[],
  unit: { connectorId: string; action: string; risk: RiskLevel },
): KillSwitch | undefined {
  const stops = (s: KillSwitch | undefined) =>
    s && (s.mode === 'off' || unit.risk !== 'read') ? s : undefined;
  const byKey = new Map(switches.map((s) => [s.key, s]));
  return (
    stops(byKey.get(switchKey(unit.connectorId, unit.action))) ??
    stops(byKey.get(switchKey(unit.connectorId))) ??
    stops(byKey.get('*'))
  );
}

/** What the AI is told when a switch stops its call (the admin's reason stays internal). */
export function switchMessage(s: KillSwitch, service: string, action: string): string {
  const what = s.action ? `"${action}" in ${service}` : s.connectorId ? service : 'every connected service';
  const mode =
    s.mode === 'read_only'
      ? `${BRAND.name} has made ${what} read-only for a while: reading works, changes are paused.`
      : `${BRAND.name} has turned off ${what} for a while.`;
  return `${mode} This is temporary and on ${BRAND.name}'s side, not the user's account; nothing was sent to ${service}. Tell the user and try again later.`;
}

export class KillSwitches {
  private cache: { at: number; rows: KillSwitch[] } | undefined;
  private loading: Promise<KillSwitch[]> | undefined;

  constructor(
    private readonly deps: {
      db: Db;
      listener?: DbListener;
      /** Whether a service (and action) exists; a typo must not switch off nothing. */
      known?: (connectorId: string, action?: string) => boolean;
      /** How long the in-memory copy is trusted while notifications arrive (default 60 s). */
      ttlMs?: number;
      now?: () => number;
    },
  ) {
    deps.listener?.listen(
      SWITCH_CHANNEL,
      () => this.invalidate(),
      () => this.invalidate(),
    );
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Without notifications another instance's change is seen within seconds, not a minute. */
  private get ttlMs(): number {
    return this.deps.listener?.connected ? (this.deps.ttlMs ?? 60_000) : 5_000;
  }

  invalidate(): void {
    this.cache = undefined;
  }

  /** Switches in force now, from memory when fresh. One query at most per TTL, however many calls. */
  async active(): Promise<KillSwitch[]> {
    const now = this.now();
    if (this.cache && now - this.cache.at < this.ttlMs) return live(this.cache.rows, now);
    this.loading ??= this.load().finally(() => {
      this.loading = undefined;
    });
    return live(await this.loading, now);
  }

  private async load(): Promise<KillSwitch[]> {
    const at = this.now();
    const rows = (await this.deps.db.select().from(killSwitches)) as KillSwitch[];
    this.cache = { at, rows };
    return rows;
  }

  /** Switches in force, read from the database (admin views, CLI). Most general first. */
  async list(): Promise<KillSwitch[]> {
    this.invalidate();
    return order(await this.active());
  }

  /** Sets (or replaces) the switch for what the input covers. */
  async set(input: SwitchInput): Promise<KillSwitch> {
    const connectorId = input.connectorId?.trim() || null;
    const action = input.action?.trim() || null;
    const reason = input.reason.trim().slice(0, 500);
    if (!reason) throw new AppError(400, 'switch_reason', 'Say why (the reason is kept for the admins)');
    if (action && !connectorId) throw new AppError(400, 'switch_action', 'An action needs its service');
    if (action && input.mode !== 'off')
      throw new AppError(400, 'switch_action_mode', 'A single action can only be turned off');
    for (const id of [connectorId, action]) {
      if (id && !ID.test(id)) throw new AppError(400, 'switch_unknown', `Unknown service or action: ${id}`);
    }
    if (connectorId && this.deps.known && !this.deps.known(connectorId, action ?? undefined))
      throw new AppError(
        400,
        'switch_unknown',
        `Unknown service or action: ${switchKey(connectorId, action)}`,
      );
    if (input.expiresAt && input.expiresAt.getTime() <= this.now())
      throw new AppError(400, 'past_date', 'The end must be in the future');
    const key = switchKey(connectorId, action);
    const values = {
      key,
      connectorId,
      action,
      mode: input.mode,
      reason,
      setBy: input.setBy,
      createdAt: new Date(this.now()),
      expiresAt: input.expiresAt ?? null,
    };
    const [row] = await this.deps.db.transaction(async (tx) => {
      // Expired switches are history: they go whenever switches change.
      await tx.delete(killSwitches).where(lte(killSwitches.expiresAt, new Date(this.now())));
      const saved = await tx
        .insert(killSwitches)
        .values(values)
        .onConflictDoUpdate({ target: killSwitches.key, set: values })
        .returning();
      await tx.execute(sql`select pg_notify(${SWITCH_CHANNEL}, ${key})`);
      return saved;
    });
    this.invalidate();
    return row as KillSwitch;
  }

  /** Turns a switch back off (the service works again). Returns the removed switch, if there was one. */
  async clear(key: string): Promise<KillSwitch | undefined> {
    const [row] = await this.deps.db.transaction(async (tx) => {
      const removed = await tx.delete(killSwitches).where(eq(killSwitches.key, key)).returning();
      await tx.execute(sql`select pg_notify(${SWITCH_CHANNEL}, ${key})`);
      return removed;
    });
    this.invalidate();
    return row as KillSwitch | undefined;
  }

  /** The switch that stops this call, if any. */
  async blocking(unit: {
    connectorId: string;
    action: string;
    risk: RiskLevel;
  }): Promise<KillSwitch | undefined> {
    const switches = await this.active();
    return switches.length ? blockingSwitch(switches, unit) : undefined;
  }

  /**
   * Whether background work with a service (polling, sessions, token refresh, account checks)
   * waits: the service, or every service, is turned off. Read-only and single actions do not stop it.
   */
  async paused(connectorId: string): Promise<boolean> {
    const switches = await this.active();
    return switches.some(
      (s) => s.mode === 'off' && !s.action && (s.connectorId ?? connectorId) === connectorId,
    );
  }

  /** Services turned off as a whole, by id, and whether every service is (status, health). */
  async pausedServices(): Promise<{ all: boolean; services: string[] }> {
    const off = (await this.active()).filter((s) => s.mode === 'off' && !s.action);
    return {
      all: off.some((s) => s.connectorId === null),
      services: off.flatMap((s) => (s.connectorId ? [s.connectorId] : [])),
    };
  }
}

function live(rows: KillSwitch[], now: number): KillSwitch[] {
  return rows.filter((s) => !s.expiresAt || s.expiresAt.getTime() > now);
}

function order(rows: KillSwitch[]): KillSwitch[] {
  const rank = (s: KillSwitch) => (s.connectorId ? (s.action ? 2 : 1) : 0);
  return [...rows].sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
}
