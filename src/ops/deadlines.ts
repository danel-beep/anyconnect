/**
 * Dates the hub depends on that come from outside: a service turning off an API or a kind of token,
 * a version going out of support. Each is shown on the admin System page once it is near, and the
 * admins are reminded (ops alerts: Telegram, then email) on fixed days before it.
 *
 * Add an entry when a service announces a sunset that needs work here (docs/CONNECTORS.md, «Сроки
 * сервисов»), with the text in both languages under `deadline.<id>` in `src/web/i18n/app.ts`; remove
 * it once the work is done and the date has passed. Dates are UTC days. Where a service names only a
 * month, the first day of that month is used, so the reminder is early rather than late.
 */
export interface Deadline {
  /** Stable id; the texts are `deadline.<id>` and `deadline.<id>.action`. */
  id: string;
  /** The UTC day it happens, YYYY-MM-DD. */
  on: string;
  /** The connector it concerns, when there is one. */
  service?: string;
  /** Where the service announced it. */
  source: string;
}

export const DEADLINES: readonly Deadline[] = [
  {
    id: 'zendesk_api_tokens',
    on: '2027-04-30',
    service: 'zendesk',
    source: 'https://support.zendesk.com/hc/en-us/articles/10840968198042',
  },
  {
    id: 'hubspot_v3',
    on: '2027-09-01',
    service: 'hubspot',
    source:
      'https://developers.hubspot.com/changelog/legacy-apis-and-legacy-apps-whats-going-unsupported-and-when',
  },
];

const DAY = 86_400_000;

/** From this many days before, a deadline is on the admin System page. */
export const SHOW_WITHIN_DAYS = 180;
/** Days before a deadline on which the admins get a reminder (and on the day itself). */
export const REMIND_AT_DAYS: readonly number[] = [90, 30, 14, 7, 1, 0];

/** Whole UTC days from the day of `now` to the deadline's day: 0 on the day, negative after it. */
export function daysLeft(deadline: Pick<Deadline, 'on'>, now: Date): number {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((Date.parse(`${deadline.on}T00:00:00Z`) - today) / DAY);
}

/** Deadlines from today to `withinDays` ahead, soonest first, with the days left. */
export function upcomingDeadlines(
  now: Date,
  withinDays = SHOW_WITHIN_DAYS,
  list: readonly Deadline[] = DEADLINES,
): Array<Deadline & { days: number }> {
  return list
    .map((d) => ({ ...d, days: daysLeft(d, now) }))
    .filter((d) => d.days >= 0 && d.days <= withinDays)
    .sort((a, b) => a.days - b.days);
}

/** The deadlines to remind about today: those exactly one of `REMIND_AT_DAYS` away. */
export function deadlinesToRemind(now: Date, list: readonly Deadline[] = DEADLINES) {
  return upcomingDeadlines(now, Math.max(...REMIND_AT_DAYS), list).filter((d) =>
    REMIND_AT_DAYS.includes(d.days),
  );
}
