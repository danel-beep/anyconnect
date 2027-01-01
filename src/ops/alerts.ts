import { and, desc, eq, gte, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import type { OpsAlertItem, OwnerNotifier } from '../core/owner-notices.js';
import type { Db } from '../db/client.js';
import { errorGroups, statusIncidents, users } from '../db/schema.js';
import type { Logger } from '../logger.js';
import type { HealthCheck } from './checks.js';
import { DEADLINES, type Deadline, deadlinesToRemind } from './deadlines.js';
import { scrubSecrets } from './scrub.js';

const MINUTE = 60_000;
const DAY = 86_400_000;

/**
 * Tells the hub's admins about problems of the hub itself, before users write in: a status page
 * component degraded or down for `alertAfterMs` (and when it works again), minutes when nothing was
 * running (learnt once it runs again), and new or reopened groups in the error tracker. One message
 * per pass, through the owner-notice channels (Telegram bot, then email).
 *
 * What was told is recorded on the rows themselves (`alerted_at`), so a retry, a restart or a second
 * instance never repeats an alert, and a failed delivery is tried again on the next pass. Short
 * blips (an incident over before `alertAfterMs`) are not worth a message; they stay on the status
 * page. A hub that is completely down cannot tell anyone: the external monitor covers that
 * (`.github/workflows/uptime.yml`, docs/OPERATIONS.md).
 */
export class OpsAlerts {
  constructor(
    private readonly deps: {
      db: Db;
      notifier: OwnerNotifier;
      /** The admin panel's System page. */
      systemUrl: string;
      logger: Logger;
      /** How long a problem lasts before it is reported (default 3 minutes). */
      alertAfterMs?: number;
      /** At most this many error examples per message. */
      maxExamples?: number;
      now?: () => number;
    },
  ) {}

  private get alertAfterMs(): number {
    return this.deps.alertAfterMs ?? 3 * MINUTE;
  }

  /** Active users with the hub-wide admin role. */
  async recipients(): Promise<string[]> {
    const rows = await this.deps.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, 'admin'), eq(users.status, 'active')));
    return rows.map((r) => r.id);
  }

  /** One pass: collects what is new, sends it to every admin, and records what was told. */
  async run(): Promise<{ items: number; delivered: boolean }> {
    const { db, logger } = this.deps;
    const now = this.deps.now?.() ?? Date.now();
    const due = new Date(now - this.alertAfterMs);
    // Older rows are history, not news (a hub back after a long break does not replay it).
    const horizon = new Date(now - DAY);
    const items: OpsAlertItem[] = [];
    const minutes = (from: Date, to: Date | number) =>
      Math.max(1, Math.round(((typeof to === 'number' ? to : to.getTime()) - from.getTime()) / MINUTE));

    const started = await db
      .select()
      .from(statusIncidents)
      .where(
        and(
          isNull(statusIncidents.endedAt),
          isNull(statusIncidents.alertedAt),
          inArray(statusIncidents.status, ['degraded', 'down']),
          lte(statusIncidents.startedAt, due),
          gte(statusIncidents.startedAt, horizon),
        ),
      )
      .orderBy(statusIncidents.startedAt);
    for (const row of started) {
      items.push({
        type: 'problem',
        component: row.component,
        status: row.status === 'down' ? 'down' : 'degraded',
        // Written by the hub's own checks (no secrets in them): kept as is, only shortened.
        detail: row.detail ? row.detail.slice(0, 300) : null,
        minutes: minutes(row.startedAt, now),
      });
    }

    const recovered = await db
      .select()
      .from(statusIncidents)
      .where(
        and(
          isNotNull(statusIncidents.endedAt),
          isNotNull(statusIncidents.alertedAt),
          isNull(statusIncidents.recoveryAlertedAt),
          inArray(statusIncidents.status, ['degraded', 'down']),
          gte(statusIncidents.endedAt, horizon),
        ),
      )
      .orderBy(statusIncidents.startedAt);
    for (const row of recovered) {
      items.push({
        type: 'recovered',
        component: row.component,
        minutes: minutes(row.startedAt, row.endedAt!),
      });
    }

    // Recorded after the fact, when sampling resumed; short gaps (a deploy) are not worth a message.
    const gaps = await db
      .select()
      .from(statusIncidents)
      .where(
        and(
          eq(statusIncidents.status, 'missing'),
          isNull(statusIncidents.alertedAt),
          gte(statusIncidents.startedAt, horizon),
        ),
      )
      .orderBy(statusIncidents.startedAt);
    const notRunning = gaps.filter(
      (row) => row.endedAt && row.endedAt.getTime() - row.startedAt.getTime() >= this.alertAfterMs,
    );
    for (const row of notRunning) {
      items.push({ type: 'not_running', from: row.startedAt, minutes: minutes(row.startedAt, row.endedAt!) });
    }

    const errors = await db
      .select({ id: errorGroups.id, source: errorGroups.source, message: errorGroups.message })
      .from(errorGroups)
      .where(and(isNull(errorGroups.alertedAt), isNull(errorGroups.resolvedAt)))
      .orderBy(desc(errorGroups.lastSeenAt))
      .limit(200);
    if (errors.length) {
      items.push({
        type: 'errors',
        count: errors.length,
        examples: errors.slice(0, this.deps.maxExamples ?? 3).map((e) => ({
          source: e.source,
          message: scrubSecrets(e.message, 160),
        })),
      });
    }

    if (items.length === 0) return { items: 0, delivered: false };

    const recipients = await this.recipients();
    const results = await Promise.all(
      recipients.map((id) =>
        this.deps.notifier.notify(id, { kind: 'ops_alert', items, url: this.deps.systemUrl }),
      ),
    );
    const delivered = results.includes('sent');
    // Every channel that exists failed right now: keep it all for the next pass.
    if (!delivered && results.includes('failed')) {
      logger.warn({ items: items.length }, 'ops alert not delivered, retrying on the next pass');
      return { items: items.length, delivered: false };
    }
    if (!delivered)
      logger.warn({ items: items.length }, 'ops alert has no admin to reach (see the alerts check)');

    const at = new Date(now);
    if (started.length)
      await db
        .update(statusIncidents)
        .set({ alertedAt: at })
        .where(
          inArray(
            statusIncidents.id,
            started.map((r) => r.id),
          ),
        );
    if (recovered.length)
      await db
        .update(statusIncidents)
        .set({ recoveryAlertedAt: at })
        .where(
          inArray(
            statusIncidents.id,
            recovered.map((r) => r.id),
          ),
        );
    // Gaps too short to report are settled too, so they are not read again.
    if (gaps.length)
      await db
        .update(statusIncidents)
        .set({ alertedAt: at, recoveryAlertedAt: at })
        .where(
          and(
            inArray(
              statusIncidents.id,
              gaps.map((r) => r.id),
            ),
            isNotNull(statusIncidents.endedAt),
          ),
        );
    if (errors.length)
      await db
        .update(errorGroups)
        .set({ alertedAt: at })
        .where(
          inArray(
            errorGroups.id,
            errors.map((e) => e.id),
          ),
        );
    if (delivered) logger.info({ items: items.length }, 'ops alert sent');
    return { items: items.length, delivered };
  }

  /**
   * Reminds the admins of the dates in `src/ops/deadlines.ts` that are one of the reminder days away.
   * Run once a day (job `ops.deadlines`): the day is the occasion, so nothing is recorded.
   */
  async remindDeadlines(
    list: readonly Deadline[] = DEADLINES,
  ): Promise<{ items: number; delivered: boolean }> {
    const now = new Date(this.deps.now?.() ?? Date.now());
    const items: OpsAlertItem[] = deadlinesToRemind(now, list).map((d) => ({
      type: 'deadline',
      id: d.id,
      on: d.on,
      days: d.days,
    }));
    if (items.length === 0) return { items: 0, delivered: false };
    const recipients = await this.recipients();
    const results = await Promise.all(
      recipients.map((id) =>
        this.deps.notifier.notify(id, { kind: 'ops_alert', items, url: `${this.deps.systemUrl}#deadlines` }),
      ),
    );
    const delivered = results.includes('sent');
    if (!delivered) this.deps.logger.warn({ items: items.length }, 'deadline reminder not delivered');
    return { items: items.length, delivered };
  }

  /**
   * Whether alerts can reach anyone: an admin exists and has a channel (Telegram linked to the hub's
   * bot, or email set up). Without one, problems are only visible in the admin panel.
   */
  check(): HealthCheck {
    return {
      name: 'alerts',
      critical: false,
      run: async () => {
        const admins = await this.recipients();
        if (admins.length === 0) return { status: 'degraded', detail: 'no admin to alert' };
        const reachable = (await Promise.all(admins.map((id) => this.deps.notifier.reachable(id)))).filter(
          Boolean,
        ).length;
        if (reachable === 0)
          return {
            status: 'degraded',
            detail: 'no admin can receive alerts: link Telegram in Settings or set up email',
          };
        return { status: 'ok', detail: `${reachable} of ${admins.length} admins reachable` };
      },
    };
  }
}
