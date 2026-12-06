import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { HealthCheck } from '../ops/checks.js';
import { FATAL_PROBLEMS } from './accounts.js';

/**
 * Health of the messaging subsystem as the hub's own fault, never a user's: a session the user
 * has to fix (logged out, banned, needs a login) is their account's problem and shows on their
 * dashboard, not here. Both checks read the database, so they see every gateway instance, embedded
 * or separate, and keep working when the gateway process itself is gone.
 */

const MINUTE = 60_000;

/**
 * Sessions the gateway should be running (personal Telegram...) are running. A session nobody
 * holds a lease on for `graceMs`, while it is not waiting for its own next attempt, means no
 * gateway is picking it up: the gateway is down, not deployed, or lacks the driver.
 */
export function messengerSessionsCheck(
  db: Db,
  options: {
    graceMs?: number;
    /** Many sessions failing at once points at the messenger or the driver, not at one account. */
    failingMin?: number;
  } = {},
): HealthCheck {
  const graceSeconds = Math.round((options.graceMs ?? 3 * MINUTE) / 1000);
  const fatal = [...FATAL_PROBLEMS];
  return {
    name: 'messenger_sessions',
    critical: false,
    components: ['messaging'],
    async run() {
      const result = await db.execute<{ expected: number; live: number; unattended: number }>(sql`
        select
          count(*)::int as expected,
          count(*) filter (where m.state = 'online' and m.lease_expires_at > now())::int as live,
          count(*) filter (
            where (m.lease_expires_at is null or m.lease_expires_at < now() - make_interval(secs => ${graceSeconds}))
              and m.updated_at < now() - make_interval(secs => ${graceSeconds})
              and (m.next_attempt_at is null or m.next_attempt_at < now() - make_interval(secs => ${graceSeconds}))
          )::int as unattended
        from messenger_accounts m
        join accounts a on a.id = m.account_id
        where a.enabled
          and m.state <> 'needs_login'
          and not (m.state = 'stopped' and m.problem is distinct from 'failing')
          and (m.problem is null or m.problem not in (${sql.join(
            fatal.map((p) => sql`${p}`),
            sql`, `,
          )}))
      `);
      const row = result.rows[0] ?? { expected: 0, live: 0, unattended: 0 };
      const { expected, live, unattended } = row;
      if (expected === 0) return { status: 'ok', detail: 'no sessions' };
      if (unattended > 0) {
        return {
          status: unattended === expected ? 'down' : 'degraded',
          detail: `gateway is not running ${unattended} of ${expected} sessions`,
        };
      }
      const failing = expected - live;
      if (failing >= (options.failingMin ?? 3) && failing * 2 >= expected) {
        return { status: 'degraded', detail: `${failing} of ${expected} sessions reconnecting` };
      }
      return { status: 'ok', detail: `${live} of ${expected} online` };
    },
  };
}

/**
 * The outbox drains: no message that could be delivered now has been due for longer than
 * `slowMs`. Messages of a session that is offline, or of an account whose sending is paused, wait
 * on purpose and do not count; a direct-API account (bot) never holds a lease, so it always can.
 */
export function outboxCheck(db: Db, options: { slowMs?: number; downMs?: number } = {}): HealthCheck {
  const slowMs = options.slowMs ?? 10 * MINUTE;
  const downMs = options.downMs ?? 30 * MINUTE;
  return {
    name: 'outbox',
    critical: false,
    components: ['messaging'],
    async run() {
      const result = await db.execute<{ stuck: number; oldest: string | null }>(sql`
        select count(*)::int as stuck,
          min(case when o.status = 'queued' then o.not_before else o.claim_expires_at end) as oldest
        from messenger_outbox o
        join accounts a on a.id = o.account_id
        left join messenger_accounts m on m.account_id = o.account_id
        where (
            (o.status = 'queued' and o.not_before < now() - make_interval(secs => ${slowMs / 1000}))
            or (o.status = 'sending' and o.claim_expires_at < now() - make_interval(secs => ${slowMs / 1000}))
          )
          and a.enabled
          and (m.send_paused_until is null or m.send_paused_until < now())
          and (m.account_id is null or m.fencing_token = 0 or (m.state = 'online' and m.lease_expires_at > now()))
      `);
      const row = result.rows[0];
      const stuck = row?.stuck ?? 0;
      if (!stuck || !row?.oldest) return { status: 'ok' };
      const waitedMs = Date.now() - new Date(row.oldest).getTime();
      return {
        status: waitedMs >= downMs ? 'down' : 'degraded',
        detail: `${stuck} ${stuck === 1 ? 'message' : 'messages'} not sent for ${Math.round(waitedMs / MINUTE)} min`,
      };
    },
  };
}
