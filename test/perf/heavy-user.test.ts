import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enableTotp, resetDatabase } from '../helpers.js';
import { growHeavyUser, type HeavyProfile } from './heavy-user.js';
import { repeated } from './query-log.js';
import { type PageVisit, startWorkload, type Workload } from './workload.js';

/**
 * Pages of a heavy user (docs/TESTING.md, «Тяжёлый пользователь»): every page of the dashboard and the
 * admin panel is measured with a little of everything (accounts, triggers and their events, team
 * members, AI apps, tokens, profiles, confirmations, browsers, people on the hub) and again with ten
 * or more of each. A page whose statement count grows with that is an N+1; a page past the budgets
 * below at that size renders a list that needs paging.
 */
const LIGHT: HeavyProfile = {
  accounts: 3,
  triggers: 2,
  eventsPerTrigger: 2,
  toolCalls: 200,
  teamMembers: 2,
  teamAccounts: 3,
  aiApps: 2,
  tokens: 2,
  profiles: 2,
  confirmations: 2,
  sessions: 2,
  otherUsers: 5,
};
const GROWTH = 10;
const MORE: HeavyProfile = {
  ...LIGHT,
  ...Object.fromEntries(Object.entries(LIGHT).map(([k, v]) => [k, v + GROWTH])),
  toolCalls: 5000,
  otherUsers: 150,
};

/** What one page may cost at `MORE` (a heavy user is several times that, see the docs). */
const BUDGET = { statements: 45, kilobytes: 400, ms: 1500 };

describe('pages of a heavy user', () => {
  let work: Workload;

  beforeAll(async () => {
    await resetDatabase();
    work = await startWorkload();
    await enableTotp(work.browser);
  }, 60_000);

  afterAll(async () => {
    await work?.close();
  });

  it('send as many statements with ten more of everything, and stay within budget', async () => {
    // With a second factor the owner has a vault: new accounts are sealed in it, as for real users.
    const grow = (to: HeavyProfile, from?: HeavyProfile) =>
      work.browser.inVault(work.hub.services, () => growHeavyUser(work.hub, to, from));
    await grow(LIGHT);
    const before = new Map([...(await work.pages({ admin: true })), ...(await work.apiRequests())]);
    expect(before.size).toBeGreaterThan(25);

    await grow(MORE, LIGHT);
    const visits: PageVisit[] = [];
    const after = new Map([
      ...(await work.pages({ admin: true, onPage: (visit) => visits.push(visit) })),
      ...(await work.apiRequests()),
    ]);

    const grown: string[] = [];
    for (const [key, queries] of before) {
      const later = after.get(key);
      if (!later || later.length - queries.length < GROWTH / 2) continue;
      grown.push(
        `${key}: ${queries.length} → ${later.length} statements\n    ${repeated(later, GROWTH - 1).join('\n    ')}`,
      );
    }
    expect(grown, `requests that send more statements with more data:\n${grown.join('\n')}`).toEqual([]);

    const over = visits
      .filter(
        (v) => v.queries.length > BUDGET.statements || v.bytes > BUDGET.kilobytes * 1024 || v.ms > BUDGET.ms,
      )
      .map(
        (v) =>
          `${v.shape}: ${v.queries.length} statements, ${Math.round(v.bytes / 1024)} KB, ${Math.round(v.ms)} ms`,
      );
    expect(over, `pages over the budget ${JSON.stringify(BUDGET)}:\n${over.join('\n')}`).toEqual([]);
  }, 240_000);
});
