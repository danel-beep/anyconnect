import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { gte, sql } from 'drizzle-orm';
import type pg from 'pg';
import { type Db, READ_ONLY_SQL } from '../db/client.js';
import { MIGRATIONS_FOLDER } from '../db/migrate.js';
import { toolCalls } from '../db/schema.js';
import type { JobDefinition } from '../jobs/queue.js';
import type { JobRun } from '../jobs/runs.js';
import type { HealthCheck, StatusComponent } from './checks.js';

/** What the status and checks say while the database accepts no changes. */
export const READ_ONLY_DETAIL = 'read-only: changes cannot be saved';

/**
 * Postgres answers, accepts changes, and how fast. Read-only is `degraded`, not `down`: pages and
 * reads still work, and taking every instance out of rotation (/readyz) would make it worse.
 */
export function databaseCheck(pool: pg.Pool, slowMs = 1000): HealthCheck {
  return {
    name: 'database',
    critical: true,
    components: ['database', 'web', 'mcp', 'messaging'],
    async run() {
      const started = performance.now();
      const { rows } = await pool.query<{ read_only: boolean }>(READ_ONLY_SQL);
      const ms = Math.round(performance.now() - started);
      if (rows[0]?.read_only) return { status: 'degraded', detail: READ_ONLY_DETAIL };
      return ms > slowMs
        ? { status: 'degraded', detail: `slow: ${ms} ms` }
        : { status: 'ok', detail: `${ms} ms` };
    },
  };
}

/** What the database takes on disk, in bytes (the database only: WAL and other databases not counted). */
export const DATABASE_SIZE_SQL = 'select pg_database_size(current_database())::bigint as bytes';

/**
 * How full the database's disk is, against the plan's storage (`DATABASE_DISK_LIMIT_MB`): degraded
 * from 85% (time to clean up or grow the disk, docs/OPERATIONS.md «Аварии»), down from 95%. Not
 * critical: a full-looking disk is no reason to take instances out of rotation. WAL and temporary
 * files come on top of this number, hence the margin.
 */
export function databaseDiskCheck(pool: pg.Pool, limitBytes: number): HealthCheck {
  return {
    name: 'database_disk',
    critical: false,
    components: ['database'],
    async run() {
      const { rows } = await pool.query<{ bytes: string }>(DATABASE_SIZE_SQL);
      const bytes = Number(rows[0]?.bytes ?? 0);
      const share = bytes / limitBytes;
      const detail = `${Math.round(share * 100)}% full (${Math.round(bytes / 1048576)} of ${Math.round(limitBytes / 1048576)} MB)`;
      return { status: share >= 0.95 ? 'down' : share >= 0.85 ? 'degraded' : 'ok', detail };
    },
  };
}

/** Migrations this build ships with (from drizzle/meta/_journal.json). */
export function expectedMigrations(folder = MIGRATIONS_FOLDER): { count: number; lastWhen: number } {
  const journal = JSON.parse(readFileSync(join(folder, 'meta', '_journal.json'), 'utf8')) as {
    entries: { when: number }[];
  };
  return { count: journal.entries.length, lastWhen: Math.max(0, ...journal.entries.map((e) => e.when)) };
}

export interface MigrationState {
  /** Migrations this build ships with. */
  expected: number;
  /** Migrations recorded in the database. */
  applied: number;
  /** `pending`: the database is behind this build; `ahead`: a newer build migrated it (a rollback). */
  state: 'current' | 'pending' | 'ahead';
}

export async function migrationState(pool: pg.Pool, folder = MIGRATIONS_FOLDER): Promise<MigrationState> {
  const expected = expectedMigrations(folder);
  const exists = await pool.query("select to_regclass('drizzle.__drizzle_migrations') as t");
  let applied = 0;
  let lastApplied = 0;
  if (exists.rows[0]?.t) {
    const result = await pool.query<{ n: string; last: string | null }>(
      'select count(*) as n, max(created_at) as last from drizzle.__drizzle_migrations',
    );
    applied = Number(result.rows[0]?.n ?? 0);
    lastApplied = Number(result.rows[0]?.last ?? 0);
  }
  const state =
    lastApplied > expected.lastWhen || applied > expected.count
      ? 'ahead'
      : applied < expected.count
        ? 'pending'
        : 'current';
  return { expected: expected.count, applied, state };
}

/** The database schema matches this build. */
export function migrationsCheck(pool: pg.Pool, folder = MIGRATIONS_FOLDER): HealthCheck {
  return {
    name: 'migrations',
    critical: true,
    components: ['database', 'web', 'mcp', 'messaging'],
    async run() {
      const m = await migrationState(pool, folder);
      if (m.state === 'pending')
        return { status: 'down', detail: `${m.expected - m.applied} migrations not applied` };
      if (m.state === 'ahead')
        return { status: 'degraded', detail: 'the database was migrated by a newer version' };
      return { status: 'ok', detail: `${m.applied} applied` };
    },
  };
}

/**
 * Recurring jobs ran recently enough and are not failing over and over. A job that has not run
 * since the hub started is given its full period before it counts as late.
 */
export function jobsCheck(deps: {
  definitions: () => readonly JobDefinition<any>[];
  runs: () => Promise<JobRun[]>;
  startedAt?: number;
  now?: () => number;
}): HealthCheck {
  const startedAt = deps.startedAt ?? Date.now();
  return {
    name: 'jobs',
    critical: false,
    components: ['jobs'],
    async run() {
      const now = deps.now?.() ?? Date.now();
      const runs = new Map((await deps.runs()).map((r) => [r.name, r]));
      const late: string[] = [];
      const failing: string[] = [];
      for (const job of deps.definitions()) {
        if (!job.expectEveryMs) continue;
        const run = runs.get(job.name);
        const lastOk = run?.lastSucceededAt?.getTime() ?? 0;
        if (now - Math.max(lastOk, startedAt) > job.expectEveryMs) late.push(job.name);
        if ((run?.consecutiveFailures ?? 0) >= 3) failing.push(job.name);
      }
      if (late.length || failing.length) {
        const parts = [
          ...(late.length ? [`late: ${late.join(', ')}`] : []),
          ...(failing.length ? [`failing: ${failing.join(', ')}`] : []),
        ];
        return { status: 'degraded', detail: parts.join('; ') };
      }
      return { status: 'ok' };
    },
  };
}

/**
 * The Node.js event loop is not blocked: long pauses make every request slow, whatever the
 * database says. Measured continuously; p99 of the last interval.
 */
export function eventLoopCheck(degradedMs = 500): HealthCheck & { stop(): void } {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  return {
    name: 'event_loop',
    critical: false,
    components: ['web', 'mcp'],
    async run() {
      const p99 = Math.round(histogram.percentile(99) / 1e6);
      histogram.reset();
      return p99 > degradedMs
        ? { status: 'degraded', detail: `p99 delay ${p99} ms` }
        : { status: 'ok', detail: `p99 ${p99} ms` };
    },
    stop: () => histogram.disable(),
  };
}

/**
 * Asks the hub through its public address, the way users and AI apps reach it (DNS, TLS, the
 * platform's balancer and proxy). The other checks run inside the process and cannot see those.
 */
export function publicProbeCheck(options: {
  name: string;
  components: readonly StatusComponent[];
  url: string;
  init?: RequestInit;
  /** Statuses that mean "working" (e.g. 401 for /mcp without a token). */
  expect: readonly number[];
  fetch?: typeof fetch;
  slowMs?: number;
}): HealthCheck {
  return {
    name: options.name,
    critical: false,
    components: options.components,
    async run(signal) {
      const started = performance.now();
      const response = await (options.fetch ?? fetch)(options.url, {
        ...options.init,
        redirect: 'manual',
        signal,
      });
      await response.body?.cancel().catch(() => {});
      const ms = Math.round(performance.now() - started);
      if (!options.expect.includes(response.status))
        return { status: 'down', detail: `HTTP ${response.status}` };
      return ms > (options.slowMs ?? 3000)
        ? { status: 'degraded', detail: `slow: ${ms} ms` }
        : { status: 'ok', detail: `${ms} ms` };
    },
  };
}

/**
 * Connected services that keep failing on their side right now, across all users: at least
 * `minCalls` calls in the window and at least `ratio` of them failed upstream, timed out or hit an open circuit. A
 * service being down is not the hub being down, so this only ever degrades.
 */
export function connectionsCheck(deps: {
  db: Db;
  /** Built-in services by id (user-defined services are private and not reported). */
  services: () => ReadonlyMap<string, string>;
  /** Services an admin turned off (`src/ops/switches.ts`): users cannot use them, so they count too. */
  switchedOff?: () => Promise<{ all: boolean; services: string[] }>;
  windowMs?: number;
  minCalls?: number;
  ratio?: number;
}): HealthCheck {
  return {
    name: 'connections',
    critical: false,
    components: ['connections'],
    async run() {
      const since = new Date(Date.now() - (deps.windowMs ?? 10 * 60_000));
      const rows = await deps.db
        .select({
          connectorId: toolCalls.connectorId,
          total: sql<number>`count(*)`.mapWith(Number),
          failed:
            sql<number>`count(*) filter (where ${toolCalls.status} = 'error' and ${toolCalls.outcome} in ('upstream', 'timeout', 'circuit_open'))`.mapWith(
              Number,
            ),
        })
        .from(toolCalls)
        .where(gte(toolCalls.createdAt, since))
        .groupBy(toolCalls.connectorId);
      const names = deps.services();
      const failing = rows
        .filter(
          (r) =>
            r.connectorId &&
            names.has(r.connectorId) &&
            r.total >= (deps.minCalls ?? 5) &&
            r.failed / r.total >= (deps.ratio ?? 0.5),
        )
        .map((r) => names.get(r.connectorId!)!)
        .sort();
      const off = await deps.switchedOff?.();
      const paused = off?.all
        ? ['all services (paused)']
        : (off?.services ?? [])
            .filter((id) => names.has(id))
            .map((id) => `${names.get(id)!} (paused)`)
            .sort();
      const problems = [...paused, ...failing.filter((name) => !paused.includes(`${name} (paused)`))];
      return problems.length ? { status: 'degraded', detail: problems.join(', ') } : { status: 'ok' };
    },
  };
}
