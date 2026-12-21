/**
 * Live updates in a real browser (`data-poll` in site.js): a request the AI makes while the
 * Confirmations, Activity, Overview or Services page is open shows up without a reload, copy buttons
 * and row menus in a refreshed block still work and what the user picked outside the live blocks stays.
 * For keyboard and screen-reader users: focus stays where it was and the news is read out.
 * Runs with `npm run test:visual` (needs Postgres and Chromium).
 */
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import demo from '../../src/connectors/builtin/demo.js';
import { ConnectorRegistry } from '../../src/connectors/registry.js';
import { defineConnector } from '../../src/connectors/sdk.js';
import type { Principal } from '../../src/core/principal.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from '../helpers.js';

const inbox = defineConnector({
  id: 'inbox',
  name: 'Inbox',
  description: 'A test mailbox',
  version: '1.0.0',
  actions: (action) => [
    action({
      name: 'send',
      description: 'Sends an email',
      input: z.object({ to: z.string(), text: z.string() }),
      risk: 'dangerous',
      run: ({ to }) => ({ to }),
    }),
  ],
});

let hub: TestHub;
let browser: Browser;
let principal: Principal;
let cookies: [string, string][];
let workId: string;

const call = async (tool: string, args: Record<string, unknown>) => {
  const caller = { ...principal };
  return hub.services.hub.callTool(caller, await hub.services.hub.getCatalog(caller), tool, args);
};

async function openPage(path: string) {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const url = new URL(hub.baseUrl);
  await context.addCookies(
    cookies.map(([name, value]) => ({ name, value, domain: url.hostname, path: '/' })),
  );
  const page = await context.newPage();
  await page.goto(hub.baseUrl + path);
  return { page, context };
}

/**
 * Refreshes the live blocks now, as the page does when the user comes back to its tab, instead of
 * waiting up to 10 s for the next timed refresh. The first test keeps the timer, so that path is
 * still covered; if a timed refresh is already under way the page skips this one and the next tick
 * brings the change (the waits below allow for it).
 */
const refreshNow = (page: Page) =>
  page.evaluate(() => (globalThis as any).document.dispatchEvent(new Event('visibilitychange')));

describe('live updates', () => {
  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({
      connectors: new ConnectorRegistry().register(demo).register(inbox),
      env: { CONFIRMATION_WAIT_SECONDS: '0' },
    });
    const owner = new TestBrowser(hub.baseUrl);
    await owner.login();
    cookies = owner.cookieEntries();
    const s = hub.services;
    const workspaceId = (await s.db.query.workspaces.findFirst())!.id;
    const userId = (await s.db.query.users.findFirst())!.id;
    workId = (await s.accounts.create(workspaceId, { connectorId: 'inbox', name: 'work', label: 'Work' })).id;
    const aiClientId = (await s.aiClients.createUnique(workspaceId, 'Claude', 'oauth')).id;
    principal = {
      kind: 'oauth',
      userId,
      workspaceId,
      scopes: ['mcp'],
      clientId: 'client_test',
      credentialId: 'grant_test',
      aiClientId,
    };
    browser = await chromium.launch(
      process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {},
    );
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await hub?.close();
  });

  it('shows a new confirmation request on the open page without a reload', async () => {
    const { page, context } = await openPage('/confirm');
    await page.locator('#pending-live .empty-state').waitFor();
    // A keyboard user is on the link in the empty card, which the new request replaces.
    await page.locator('#pending-live a[href="/app/rules"]').focus();
    await call('inbox_send', { account: 'work', to: 'anna@example.com', text: 'Q3 numbers' });
    await page.locator('#pending-live .pending-call').waitFor({ timeout: 15_000 });
    await expect(page.locator('#pending-live').textContent()).resolves.toContain('anna@example.com');
    // Screen readers hear about it, and focus stays in the block instead of falling to the page top.
    await expect.poll(() => page.locator('#live-news').textContent()).toMatch(/1/);
    await expect(page.evaluate(() => (globalThis as any).document.activeElement.id)).resolves.toBe(
      'pending-live',
    );
    await context.close();
  }, 30_000);

  it('turns the first-run card into the log once the AI acts, and copy buttons keep working', async () => {
    await hub.services.database.pool.query('delete from pending_calls');
    await hub.services.database.pool.query('delete from tool_calls');
    const { page, context } = await openPage('/app/activity');
    await page.locator('#activity-try-0').waitFor();
    await page.locator('[data-copy="#activity-try-0"]').click();
    await expect(
      page.evaluate(() => (globalThis as any).navigator.clipboard.readText() as Promise<string>),
    ).resolves.toContain('Manyplug');
    // The empty card asks the user to try a request: the new action appears in the same card.
    await call('demo_echo', { account: 'main', message: 'hi' });
    await refreshNow(page);
    await page.locator('#activity-live table.calls').waitFor({ timeout: 15_000 });
    await context.close();
  }, 30_000);

  it('ticks the first steps on the open overview and keeps the AI app the user picked', async () => {
    await hub.services.database.pool.query('delete from tool_calls');
    const { page, context } = await openPage('/app');
    const count = page.locator('#overview-status .onboard-count');
    // A service is there (the demo accounts); the AI app is not yet, so the full AI card shows.
    await expect(count.textContent()).resolves.toMatch(/\D1\D/);
    const chatgpt = page.locator('#connect-ai [role=tab]', { hasText: 'ChatGPT' });
    await chatgpt.click();
    // The user adds the app elsewhere (here: a token), then the AI uses a service.
    await hub.services.apiTokens.create({
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      name: 'Agent',
    });
    await refreshNow(page);
    await expect.poll(() => count.textContent(), { timeout: 15_000 }).toMatch(/\D2\D/);
    // The AI card is not a live block: the app the user picked is still picked.
    await expect(chatgpt.getAttribute('aria-selected')).resolves.toBe('true');
    await call('demo_echo', { account: 'main', message: 'hi' });
    await refreshNow(page);
    await page.locator('#overview-status .onboard').waitFor({ state: 'detached', timeout: 15_000 });
    await page.locator('#overview-lists table.calls').waitFor();
    await context.close();
  }, 45_000);

  it('shows an account connected elsewhere on the open Services page, and its menu works', async () => {
    const { page, context } = await openPage('/app/services');
    const rows = page.locator('#services-live .acc[id^="acc-"]');
    await expect(rows.count()).resolves.toBe(1);
    const menuOf = (id: string) => page.locator(`#acc-${id} details[data-menu]`);
    // A menu the user has open is not pulled away by a refresh: the block waits for it to close.
    await menuOf(workId).locator('summary').click();
    const home = await hub.services.accounts.create(principal.workspaceId, {
      connectorId: 'inbox',
      name: 'home',
      label: 'Home',
    });
    const refreshed = page.waitForResponse((r) => r.request().headers()['x-live-update'] === '1', {
      timeout: 15_000,
    });
    await refreshNow(page);
    await refreshed;
    await expect(rows.count()).resolves.toBe(1);
    await expect(menuOf(workId).getAttribute('open')).resolves.toBe('');
    await page.keyboard.press('Escape');
    await refreshNow(page);
    await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(2);
    await expect(page.locator('#svc-n-inbox').textContent()).resolves.toMatch(/2/);
    // The rows the refresh brought in have working menus: one open at a time, outside click closes.
    await menuOf(home.id).locator('summary').click();
    // (toggle fires a moment after the click, hence the polls)
    await expect
      .poll(() => page.locator(`#acc-${home.id} .menu-pop`).getAttribute('class'))
      .toContain('floating');
    await menuOf(workId).locator('summary').click();
    await expect.poll(() => menuOf(home.id).getAttribute('open')).toBeNull();
    await page.locator('h1').click();
    await expect.poll(() => menuOf(workId).getAttribute('open')).toBeNull();
    // From the keyboard: Escape closes the menu and returns to its button, tabbing out closes it too.
    await menuOf(home.id).locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => menuOf(home.id).getAttribute('open')).toBe('');
    await page.keyboard.press('Escape');
    await expect.poll(() => menuOf(home.id).getAttribute('open')).toBeNull();
    await expect(
      menuOf(home.id)
        .locator('summary')
        .evaluate((s) => s === s.ownerDocument.activeElement),
    ).resolves.toBe(true);
    await page.keyboard.press('Enter');
    await expect.poll(() => menuOf(home.id).getAttribute('open')).toBe('');
    await page.locator(`#acc-${workId} .acc-link`).focus();
    await expect.poll(() => menuOf(home.id).getAttribute('open')).toBeNull();
    await context.close();
  }, 60_000);

  it('keeps keyboard focus on the same button when the Services list refreshes, and reads out the news', async () => {
    const { page, context } = await openPage('/app/services');
    const rows = page.locator('#services-live .acc[id^="acc-"]');
    const before = await rows.count();
    const test = page.locator(`#acc-${workId} form[action$="/test"] button`);
    await test.focus();
    await hub.services.accounts.create(principal.workspaceId, {
      connectorId: 'inbox',
      name: 'travel',
      label: 'Travel',
    });
    await refreshNow(page);
    await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(before + 1);
    // The button is a new element after the refresh, but focus is on it, not on the page.
    await expect(test.evaluate((b) => b === b.ownerDocument.activeElement)).resolves.toBe(true);
    // The new count is read out: the list heading ("Connected 3"), as it reads now.
    const heading = (await page.locator('#services-live h2').textContent())!.replace(/\s+/g, ' ').trim();
    await expect.poll(() => page.locator('#live-news').textContent()).toBe(heading);
    await context.close();
  }, 30_000);

  it('follows a trigger changed elsewhere, keeps unsaved edits, and says when it changed or was deleted', async () => {
    const session: Principal = { ...principal, kind: 'session', scopes: [] };
    const triggers = hub.services.triggers.service;
    const trigger = await triggers.create(session, {
      name: 'From Alice',
      when: 'message',
      filter: { from: 'Alice' },
      do: 'check',
      task: 'Summarize it',
    });
    const { page, context } = await openPage(`/app/triggers/${trigger.id}`);
    const name = page.locator('#trigger-edit input[name="name"]');
    const stale = page.locator('#trigger-edit-live [data-stale-note]');
    await expect(name.inputValue()).resolves.toBe('From Alice');

    // Not editing yet: a rename in another window (or by the AI app) shows up in the form.
    await triggers.update(session, trigger.id, { name: 'From Alice (work)' });
    await refreshNow(page);
    await expect.poll(() => name.inputValue(), { timeout: 15_000 }).toBe('From Alice (work)');
    await expect(stale.isHidden()).resolves.toBe(true);

    // Now the user types, and clicks away: another change does not wipe what they typed; a note says so.
    await name.fill('Alice, urgent');
    await page.locator('h1').click();
    await triggers.update(session, trigger.id, { filter: { from: 'Bob' } });
    await refreshNow(page);
    await expect.poll(() => stale.isVisible(), { timeout: 15_000 }).toBe(true);
    await expect(name.inputValue()).resolves.toBe('Alice, urgent');
    const note = (await stale.textContent())!.trim();
    await expect.poll(() => page.locator('#live-news').textContent()).toBe(note);

    // Saving it is refused and shows the user's version to save on purpose.
    await page.locator('#trigger-edit button[type="submit"]').click();
    await page.waitForURL(`**/app/triggers/${trigger.id}`);
    await expect(page.locator('#trigger-edit-live').getAttribute('data-poll')).resolves.toBeNull();
    await expect(name.inputValue()).resolves.toBe('Alice, urgent');
    await context.close();

    // Deleted elsewhere while open: the page says so.
    const again = await openPage(`/app/triggers/${trigger.id}`);
    await triggers.delete(principal.workspaceId, trigger.id);
    await refreshNow(again.page);
    await expect
      .poll(() => again.page.locator('[data-gone-note]').isVisible(), { timeout: 15_000 })
      .toBe(true);
    await again.context.close();
  }, 45_000);

  it('keeps the words in a list filter through a refresh and filters the new rows too', async () => {
    const s = hub.services;
    await s.entitlements.setPlan(principal.workspaceId, 'unlimited');
    for (const name of ['Support', 'Billing', 'Sales US', 'Legal', 'Press', 'Jobs', 'Partners'])
      await s.accounts.create(principal.workspaceId, {
        connectorId: 'inbox',
        name: name.toLowerCase().replace(' ', '-'),
        label: name,
      });
    const { page, context } = await openPage('/app/services');
    const rows = () =>
      page
        .locator('#acc-list .acc')
        .evaluateAll((els) => els.filter((e) => !e.closest('[hidden]')).map((e) => e.id));
    const visibleLabels = () =>
      page
        .locator('#acc-list .acc .acc-link')
        .evaluateAll((els) => els.filter((e) => !e.closest('[hidden]')).map((e) => e.textContent?.trim()));
    await page.locator('#acc-q').fill('sales');
    await expect(visibleLabels()).resolves.toEqual(['Sales US']);

    // An account connected elsewhere while the list is filtered: the words stay and still apply.
    await s.accounts.create(principal.workspaceId, {
      connectorId: 'inbox',
      name: 'sales-eu',
      label: 'Sales EU',
    });
    await s.accounts.create(principal.workspaceId, {
      connectorId: 'inbox',
      name: 'archive',
      label: 'Archive',
    });
    await page.locator('h1').click();
    await refreshNow(page);
    await expect
      .poll(async () => (await visibleLabels()).sort(), { timeout: 15_000 })
      .toEqual(['Sales EU', 'Sales US']);
    await expect(page.locator('#acc-q').inputValue()).resolves.toBe('sales');
    // Clearing the field shows them all again, the one added meanwhile included.
    await page.locator('#acc-q-clear').click();
    await expect.poll(async () => (await rows()).length).toBeGreaterThanOrEqual(10);
    await expect(visibleLabels()).resolves.toContain('Archive');
    await context.close();
  }, 45_000);

  it('asks once per tick however often the AI acts, and does not grow in memory', async () => {
    const s = hub.services;
    await s.accounts.create(principal.workspaceId, {
      connectorId: 'demo',
      name: 'loop',
      label: 'Loop',
      credentials: { secret: 'demo-secret' },
    });
    const context = await browser.newContext();
    const url = new URL(hub.baseUrl);
    await context.addCookies(
      cookies.map(([name, value]) => ({ name, value, domain: url.hostname, path: '/' })),
    );
    const page = await context.newPage();
    // The page's clock is ours: each "10 seconds" below is one tick of the live refresh.
    await page.clock.install();
    await page.goto(`${hub.baseUrl}/app`);
    let refreshes = 0;
    page.on('request', (r) => {
      if (r.headers()['x-live-update']) refreshes++;
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    const measure = async () => {
      await cdp.send('HeapProfiler.collectGarbage');
      const { metrics } = await cdp.send('Performance.getMetrics');
      const metric = (name: string) => metrics.find((m) => m.name === name)?.value ?? 0;
      return {
        heap: metric('JSHeapUsedSize'),
        nodes: metric('Nodes'),
        listeners: metric('JSEventListeners'),
      };
    };
    const tick = async (burst: number) => {
      // A burst of calls between two ticks, as an AI app working through a task makes them.
      for (let i = 0; i < burst; i++) await call('demo_echo', { account: 'loop', text: `step ${i}` });
      const answered = page.waitForResponse((r) => Boolean(r.request().headers()['x-live-update']));
      await page.clock.runFor(10_000);
      await (await answered).text();
      await page.waitForTimeout(50);
    };

    for (let i = 0; i < 5; i++) await tick(5);
    // Counts the refreshes that brought news (the blocks were replaced), so the numbers below are
    // about pages that really changed.
    await page.evaluate(() => {
      const w = globalThis as any;
      w.swaps = 0;
      new w.MutationObserver(() => w.swaps++).observe(w.document.getElementById('overview-lists'), {
        childList: true,
      });
    });
    const start = await measure();
    refreshes = 0;
    for (let i = 0; i < 25; i++) await tick(5);
    const end = await measure();

    // One request per tick: busy ticks are skipped, never stacked up.
    expect(refreshes).toBe(25);
    await expect(page.evaluate(() => (globalThis as any).swaps)).resolves.toBeGreaterThan(5);
    // Swapped blocks leave nothing behind: the page stays the same size and keeps no old content.
    expect(end.nodes).toBeLessThan(start.nodes * 1.2 + 50);
    expect(end.listeners).toBeLessThanOrEqual(start.listeners + 5);
    expect(end.heap - start.heap).toBeLessThan(2_000_000);
    await context.close();
  }, 90_000);
});
