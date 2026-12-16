import type { Child } from 'hono/jsx';
import { describe, expect, it } from 'vitest';
import { monthPeriod } from '../src/billing/period.js';
import { getPlan } from '../src/billing/plans.js';
import { startSchedule } from '../src/billing/start.js';
import { inForceUntil, RENEWAL_GRACE_DAYS } from '../src/billing/subscription-state.js';
import { rfc3339 } from '../src/connectors/builtin/outlook.js';
import {
  dayAfterUntil,
  firstDayFrom,
  zonedInstant,
  zonedRfc3339,
} from '../src/connectors/builtin/shared/time.js';
import { utcDay } from '../src/hub/usage.js';
import { addMonths, utcMoment } from '../src/lib/time.js';
import { utcDayStart } from '../src/triggers/match.js';
import { requestEnd } from '../src/web/admin.js';
import { composeEmail } from '../src/web/emails.js';
import { translator } from '../src/web/i18n.js';
import { LocalTime, tWith } from '../src/web/ui.js';

/**
 * Time zones, daylight saving and leap days (Dec 16 2026 check). The hub keeps every moment in UTC;
 * these pin the places where a zone or the calendar comes in: wall-clock times of calendars, the
 * whole-day filters of mail services, month arithmetic, and how moments are told to people and AI.
 */

const iso = (ms: number) => new Date(ms).toISOString();

describe('wall-clock times in a zone', () => {
  it('uses the offset in force on that date, across DST in Europe and the US', () => {
    expect(zonedRfc3339('2026-03-28T09:00:00', 'Europe/Berlin')).toBe('2026-03-28T09:00:00+01:00');
    expect(zonedRfc3339('2026-03-30T09:00:00', 'Europe/Berlin')).toBe('2026-03-30T09:00:00+02:00');
    expect(zonedRfc3339('2026-10-26T09:00:00', 'Europe/Berlin')).toBe('2026-10-26T09:00:00+01:00');
    expect(zonedRfc3339('2026-03-07T09:00:00', 'America/New_York')).toBe('2026-03-07T09:00:00-05:00');
    expect(zonedRfc3339('2026-03-09T09:00:00', 'America/New_York')).toBe('2026-03-09T09:00:00-04:00');
    expect(zonedRfc3339('2026-11-02T09:00:00', 'America/New_York')).toBe('2026-11-02T09:00:00-05:00');
    // Europe and the US switch on different weekends: London is UTC+0 when New York is already EDT.
    expect(zonedRfc3339('2026-03-20T12:00:00', 'Europe/London')).toBe('2026-03-20T12:00:00+00:00');
  });

  it('reads a repeated time (clocks go back) as the first of the two, in every zone alike', () => {
    expect(zonedRfc3339('2026-10-25T02:30:00', 'Europe/Berlin')).toBe('2026-10-25T02:30:00+02:00');
    expect(zonedRfc3339('2026-11-01T01:30:00', 'America/New_York')).toBe('2026-11-01T01:30:00-04:00');
    expect(iso(zonedInstant('2026-10-25T02:30:00', 'Europe/Berlin'))).toBe('2026-10-25T00:30:00.000Z');
  });

  it('moves a skipped time (clocks go forward) past the gap instead of inventing it', () => {
    expect(zonedRfc3339('2026-03-29T02:30:00', 'Europe/Berlin')).toBe('2026-03-29T03:30:00+02:00');
    expect(zonedRfc3339('2026-03-08T02:30:00', 'America/New_York')).toBe('2026-03-08T03:30:00-04:00');
    // Where DST starts at midnight the day starts at 01:00.
    expect(zonedRfc3339('2026-09-06T00:00:00', 'America/Santiago')).toBe('2026-09-06T01:00:00-03:00');
  });

  it('keeps half- and quarter-hour zones and leap days', () => {
    expect(zonedRfc3339('2026-12-16T00:00:00', 'Asia/Kolkata')).toBe('2026-12-16T00:00:00+05:30');
    expect(zonedRfc3339('2026-12-16T00:00:00', 'Asia/Kathmandu')).toBe('2026-12-16T00:00:00+05:45');
    expect(zonedRfc3339('2028-02-29T23:30:00', 'Pacific/Chatham')).toBe('2028-02-29T23:30:00+13:45');
    expect(zonedRfc3339('2028-02-29T08:00:00', 'Pacific/Kiritimati')).toBe('2028-02-29T08:00:00+14:00');
    expect(zonedRfc3339('2026-02-29T08:00:00', 'UTC')).toBeUndefined();
  });

  it('Outlook times and calendar ranges come out with the right offset around a change', () => {
    expect(rfc3339({ dateTime: '2026-11-01T01:30:00.0000000', timeZone: 'America/New_York' }, false)).toBe(
      '2026-11-01T01:30:00-04:00',
    );
    expect(rfc3339({ dateTime: '2026-03-29T00:00:00.0000000', timeZone: 'Europe/Berlin' }, true)).toBe(
      '2026-03-29',
    );
    // The bounds of a day's calendarView are that day's midnights in the account zone (23 hours long).
    const midnight = (day: string) =>
      rfc3339({ dateTime: `${day}T00:00:00`, timeZone: 'Europe/Berlin' }, false);
    expect(midnight('2026-03-29')).toBe('2026-03-29T00:00:00+01:00');
    expect(midnight('2026-03-30')).toBe('2026-03-30T00:00:00+02:00');
  });
});

describe('whole-day filters of mail services', () => {
  // A moment just after local midnight east of UTC, and late evening west of it: the local date is
  // not the UTC date, so a filter on the local date would drop mail inside the range.
  const cases = [
    { since: '2026-12-16T02:00:00+05:30', until: '2026-12-16T23:00:00+05:45' },
    { since: '2026-12-15T20:00:00-05:00', until: '2026-12-15T22:00:00-05:00' },
    { since: '2028-02-29T00:00:00Z', until: '2028-02-29T23:59:59Z' },
    { since: '2026-12-16', until: '2026-12-17' },
  ];

  it.each(cases)('keeps every moment of $since … $until in any zone', ({ since, until }) => {
    const from = firstDayFrom(since);
    const before = dayAfterUntil(until);
    for (const zone of ['Pacific/Kiritimati', 'Asia/Kathmandu', 'UTC', 'America/New_York', 'Etc/GMT+12']) {
      // The day each end falls on in that zone must be inside [from, before).
      const local = (value: string) => localDay(zone, Date.parse(value));
      expect(local(since) >= from, `${zone} since`).toBe(true);
      expect(local(until) < before, `${zone} until`).toBe(true);
    }
  });
});

/** The date of a moment on the clocks of `zone`. */
const localDay = (zone: string, at: number) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(at));

describe('calendar arithmetic in UTC', () => {
  it('adds months on the last day of a shorter month and across years', () => {
    expect(iso(addMonths(new Date('2027-01-31T15:00:00Z'), 1).getTime())).toBe('2027-02-28T15:00:00.000Z');
    expect(iso(addMonths(new Date('2028-01-31T15:00:00Z'), 1).getTime())).toBe('2028-02-29T15:00:00.000Z');
    expect(iso(addMonths(new Date('2028-02-29T00:00:00Z'), 12).getTime())).toBe('2029-02-28T00:00:00.000Z');
    expect(iso(addMonths(new Date('2026-12-16T23:59:59Z'), 1).getTime())).toBe('2027-01-16T23:59:59.000Z');
    expect(iso(addMonths(new Date('2026-03-31T00:00:00Z'), 1).getTime())).toBe('2026-04-30T00:00:00.000Z');
  });

  it('prefills the end of a requested paid period without skipping a month', () => {
    expect(requestEnd('month', new Date('2027-01-31T10:00:00Z'))).toBe('2027-02-28');
    expect(requestEnd('year', new Date('2028-02-29T10:00:00Z'))).toBe('2029-02-28');
    expect(requestEnd('month', new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-31');
  });

  it('monthly limits reset on the 1st at 00:00 UTC, leap years included', () => {
    expect(monthPeriod(new Date('2028-02-29T23:59:59.999Z'))).toMatchObject({
      start: '2028-02-01',
      end: '2028-03-01',
    });
    expect(monthPeriod(new Date('2026-12-31T23:59:59.999Z')).resetsAt.toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
    // 00:30 on Jan 1 in Berlin is still December in UTC: the reset follows UTC, as the site says.
    expect(monthPeriod(new Date('2027-01-01T00:30:00+01:00')).start).toBe('2026-12-01');
  });

  it('daily counters change at 00:00 UTC whatever the server zone', () => {
    expect(utcDay(new Date('2026-12-16T23:59:59.999Z'))).toBe('2026-12-16');
    expect(utcDay(new Date('2026-12-17T00:00:00+05:45'))).toBe('2026-12-16');
    expect(utcDayStart(new Date('2028-02-29T12:00:00-11:00')).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });

  it('durations are exact hours, so a DST weekend neither shortens nor stretches them', () => {
    const plan = getPlan('free');
    const createdAt = new Date('2026-03-27T10:00:00Z');
    for (const phase of startSchedule(plan, createdAt)) {
      expect((phase.until.getTime() - createdAt.getTime()) % 86_400_000).toBe(0);
    }
    const end = new Date('2026-10-24T12:00:00Z');
    const until = inForceUntil({
      provider: 'creem',
      externalId: 'sub_1',
      status: 'active',
      currentPeriodEnd: end,
      cancelAtPeriodEnd: false,
    });
    expect(until?.getTime()).toBe(end.getTime() + RENEWAL_GRACE_DAYS * 86_400_000);
  });
});

describe('moments told to people and to the AI', () => {
  it('gives the AI full UTC moments it can say in the user’s zone', () => {
    expect(utcMoment(new Date('2027-01-01T00:00:00.000Z'))).toBe('2027-01-01T00:00:00Z');
  });

  it('emails say the time and "UTC", not only a date that is a different day elsewhere', () => {
    const mail = (locale: 'en' | 'ru') =>
      composeEmail(
        { email: 'a@example.com', name: null, locale },
        {
          tag: 't',
          subject: 'email.trialEnding.subject',
          paragraphs: ['email.trialEnding.body'],
          cta: { label: 'email.trialEnding.cta', url: 'https://hub.example/app/billing' },
          vars: { n: 1, actions: 1, after: 1, accounts: 1 },
          dates: { date: new Date('2026-12-17T03:00:00Z') },
        },
        { billingUrl: 'https://hub.example/app/billing' },
      );
    expect(mail('en').text).toContain('December 17, 2026 at 3:00 AM UTC');
    expect(mail('ru').text).toContain('17 декабря 2026 г. в 03:00 UTC');
  });

  it('pages render a moment in UTC for the script to show in the reader’s zone', async () => {
    const parts = tWith(translator('en'), 'app.usage.resets', {
      date: LocalTime({ lang: 'en', date: new Date('2027-01-01T00:00:00Z'), withTime: true }) as Child,
    });
    const html = (await Promise.all(parts.map((part) => String(part)))).join('');
    expect(html).toBe(
      'Resets on <time datetime="2027-01-01T00:00:00.000Z" data-local="datetime">1\u00a0Jan\u00a02027,\u00a000:00\u00a0UTC</time>',
    );
    expect(tWith(translator('ru'), 'app.usage.resets', { date: 'X' })).toEqual(['Обнулится ', 'X']);
  });
});
