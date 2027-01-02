import type pg from 'pg';
import { DATABASE_SIZE_SQL } from './builtin-checks.js';

/**
 * What takes space in the database (docs/OPERATIONS.md «Аварии», "база заполнена"): the whole
 * database and its largest tables with indexes and TOAST, and what keeps each of them in check.
 */

/** Tables that grow with use and what trims them (a job, or the hourly maintenance pass). */
export const PRUNED_BY: Readonly<Record<string, string>> = {
  tool_calls: 'job activity.prune (per plan)',
  audit_events: 'job activity.prune (per plan)',
  messenger_messages: 'job messaging.prune_messages (retention)',
  messenger_outbox: 'job messaging.prune_outbox',
  trigger_events: 'job triggers.prune',
  hub_files: 'job files.prune',
  analytics_visits: 'job analytics.prune',
  analytics_pages: 'job analytics.prune',
  analytics_events: 'job analytics.prune',
  oauth_tokens: 'hourly maintenance (expired)',
  web_sessions: 'hourly maintenance (expired)',
  error_groups: 'hourly maintenance (ERROR_RETENTION_DAYS)',
  status_days: 'hourly maintenance',
  status_incidents: 'hourly maintenance',
  rate_counters: 'hourly maintenance (expired)',
};

export interface TableUsage {
  /** `schema.table`; the hub's own tables are in `public`, the job queue's in `pgboss`. */
  name: string;
  bytes: number;
  /** Planner's estimate (no full count on a large table). */
  rows: number;
  prunedBy?: string | undefined;
}

export async function databaseUsage(
  pool: pg.Pool,
  top = 15,
): Promise<{ bytes: number; tables: TableUsage[] }> {
  const [size, tables] = await Promise.all([
    pool.query<{ bytes: string }>(DATABASE_SIZE_SQL),
    pool.query<{ schema: string; table: string; bytes: string; rows: string }>(
      `select n.nspname as schema, c.relname as table, pg_total_relation_size(c.oid)::bigint as bytes,
              greatest(c.reltuples, 0)::bigint as rows
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p', 'm') and n.nspname not in ('pg_catalog', 'information_schema')
        order by pg_total_relation_size(c.oid) desc
        limit $1`,
      [top],
    ),
  ]);
  return {
    bytes: Number(size.rows[0]?.bytes ?? 0),
    tables: tables.rows.map((r) => ({
      name: `${r.schema}.${r.table}`,
      bytes: Number(r.bytes),
      rows: Number(r.rows),
      prunedBy:
        r.schema === 'public' ? PRUNED_BY[r.table] : r.schema === 'pgboss' ? 'pg-boss (archive)' : undefined,
    })),
  };
}
