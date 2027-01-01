import type { Child } from 'hono/jsx';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OwnerNotice, OwnerNotifier } from '../src/core/owner-notices.js';
import { formatDay, spansYears } from '../src/lib/locale.js';
import { createLogger } from '../src/logger.js';
import { opsAlertLines, opsAlertTitle } from '../src/notices/ops-alert-text.js';
import { OpsAlerts } from '../src/ops/alerts.js';
import {
  DEADLINES,
  type Deadline,
  daysLeft,
  deadlinesToRemind,
  REMIND_AT_DAYS,
  upcomingDeadlines,
} from '../src/ops/deadlines.js';
import { securityTxt } from '../src/routes/directories.js';
import { renderNotice } from '../src/security/owner-notifier.js';
import { type Key, translator } from '../src/web/i18n.js';
import { DayAxis } from '../src/web/ui.js';

/**
 * The turn of the year (Jan 1 2027 check): labels that leave the year out, dates that depend on the
 * clock, and the service deadlines the admins are reminded of. Calendar arithmetic across years
 * (months, periods, grace) is pinned in time-zones.test.ts.
 */

const html = async (node: Child) => String(await node);
const NBSP = '\u00a0';

afterEach(() => {
  vi.useRealTimers();
});

describe('short days across a new year', () => {
  it('leave the year out inside one year and show it on both ends across two', async () => {
    expect(formatDay('en', '2026-12-31')).toBe(`31${NBSP}Dec`);
    expect(formatDay('en', '2026-12-31', true)).toBe(`31${NBSP}Dec${NBSP}2026`);
    expect(formatDay('ru', '2027-01-01', true)).toMatch(/^1\sянв\.\s2027/);
    expect(spansYears(['2026-12-03', '2027-01-01'])).toBe(true);
    expect(spansYears(['2027-01-01', '2027-01-30'])).toBe(false);
    expect(spansYears([])).toBe(false);

    const month = (last: string) =>
      Array.from({ length: 30 }, (_, i) =>
        new Date(Date.parse(`${last}T00:00:00Z`) - (29 - i) * 86_400_000).toISOString().slice(0, 10),
      );
    const across = await html(DayAxis({ lang: 'en', days: month('2027-01-01') }) as Child);
    expect(across).toContain(`3${NBSP}Dec${NBSP}2026`);
    expect(across).toContain(`1${NBSP}Jan${NBSP}2027`);
    const inside = await html(DayAxis({ lang: 'en', days: month('2027-02-15') }) as Child);
    expect(inside).toContain(`17${NBSP}Jan<`);
    expect(inside).not.toContain('2027');
  });
});

describe('dates that follow the clock', () => {
  it('security.txt always expires in the future, also right after New Year', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    const text = securityTxt({
      publicUrl: 'https://hub.test',
      contact: 'security@hub.test',
      now: new Date(),
    });
    const expires = Date.parse(/Expires: (\S+)/.exec(text)![1]!);
    expect(expires).toBeGreaterThan(Date.now());
    expect(new Date(expires).getUTCFullYear()).toBe(2027);
  });
});

describe('service deadlines', () => {
  const at = (iso: string) => new Date(iso);

  it('count whole UTC days across the new year, whatever the time of day', () => {
    expect(daysLeft({ on: '2027-01-01' }, at('2026-12-31T23:59:59Z'))).toBe(1);
    expect(daysLeft({ on: '2027-01-01' }, at('2027-01-01T00:00:00Z'))).toBe(0);
    expect(daysLeft({ on: '2027-01-01' }, at('2027-01-01T23:59:59Z'))).toBe(0);
    expect(daysLeft({ on: '2027-03-01' }, at('2027-01-01T12:00:00Z'))).toBe(59);
    expect(daysLeft({ on: '2028-03-01' }, at('2028-02-28T12:00:00Z'))).toBe(2); // leap day between
  });

  it('show from half a year ahead, soonest first, and drop once passed', () => {
    const list: Deadline[] = [
      { id: 'b', on: '2027-06-01', source: 'https://x.test' },
      { id: 'a', on: '2027-02-01', source: 'https://x.test' },
      { id: 'old', on: '2026-12-31', source: 'https://x.test' },
      { id: 'far', on: '2028-01-01', source: 'https://x.test' },
    ];
    expect(upcomingDeadlines(at('2027-01-01T08:00:00Z'), 180, list).map((d) => [d.id, d.days])).toEqual([
      ['a', 31],
      ['b', 151],
    ]);
  });

  it('remind on the fixed days before and on the day itself', () => {
    const list: Deadline[] = [{ id: 'z', on: '2027-04-30', source: 'https://x.test' }];
    const days: number[] = [];
    for (
      let t = Date.parse('2026-12-01T08:00:00Z');
      t <= Date.parse('2027-05-05T08:00:00Z');
      t += 86_400_000
    ) {
      const due = deadlinesToRemind(new Date(t), list);
      if (due.length) days.push(due[0]!.days);
    }
    expect(days).toEqual([...REMIND_AT_DAYS]);
  });

  it('every known deadline is a real UTC day with a source and texts in both languages', () => {
    const ids = new Set<string>();
    for (const d of DEADLINES) {
      expect(ids.has(d.id)).toBe(false);
      ids.add(d.id);
      expect(d.on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(new Date(`${d.on}T00:00:00Z`).toISOString().slice(0, 10)).toBe(d.on);
      expect(d.source).toMatch(/^https:\/\//);
      for (const key of [`deadline.${d.id}`, `deadline.${d.id}.action`] as Key[]) {
        const en = translator('en')(key);
        expect(en, key).toBeTruthy();
        // Russian falls back to English when a key is missing: it must be its own text.
        expect(translator('ru')(key), key).not.toBe(en);
      }
    }
  });

  it('reach the admins in their language, with the days left and the date', async () => {
    const sent: OwnerNotice[] = [];
    const notifier: OwnerNotifier = {
      async notify(_userId, notice) {
        sent.push(notice);
        return 'sent';
      },
      async reachable() {
        return true;
      },
    } as OwnerNotifier;
    const list: Deadline[] = [{ id: 'zendesk_api_tokens', on: '2027-04-30', source: 'https://x.test' }];
    const alerts = new OpsAlerts({
      db: undefined as never,
      notifier,
      systemUrl: 'https://hub.test/admin/system',
      logger: createLogger({ level: 'silent' }),
      now: () => Date.parse('2027-04-16T08:00:00Z'),
    });
    alerts.recipients = async () => ['admin-1'];
    expect(await alerts.remindDeadlines(list)).toEqual({ items: 1, delivered: true });
    const notice = sent[0] as Extract<OwnerNotice, { kind: 'ops_alert' }>;
    expect(notice.url).toBe('https://hub.test/admin/system#deadlines');
    expect(opsAlertTitle(notice)).toBe('notice.ops.title.deadline');
    const en = opsAlertLines(translator('en'), notice).join('\n');
    expect(en).toContain('In 14 days (2027-04-30 UTC): Zendesk turns off API tokens');
    const ru = opsAlertLines(translator('ru'), notice).join('\n');
    expect(ru).toContain('Через 14 дней (2027-04-30 UTC): Zendesk отключает токены API');
    expect(renderNotice(translator('en'), notice)).toContain('a service deadline is coming');

    // Not a reminder day: nothing is sent.
    const quiet = new OpsAlerts({
      db: undefined as never,
      notifier,
      systemUrl: 'https://hub.test/admin/system',
      logger: createLogger({ level: 'silent' }),
      now: () => Date.parse('2027-04-15T08:00:00Z'),
    });
    quiet.recipients = async () => ['admin-1'];
    expect(await quiet.remindDeadlines(list)).toEqual({ items: 0, delivered: false });
    expect(sent).toHaveLength(1);
  });
});
