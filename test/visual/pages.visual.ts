import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { statusIncidents } from '../../src/db/schema.js';
import { MemoryMailer } from '../../src/mail/mailer.js';
import { FakeOidc } from '../fake-oidc.js';
import { ADMIN, enableTotp, resetDatabase, startTestHub, TestBrowser, type TestHub } from '../helpers.js';
import { growHeavyUser } from '../perf/heavy-user.js';
import { SoftwareAuthenticator } from '../webauthn-authenticator.js';
import {
  type A11yProblem,
  AXE_SOURCE,
  CLOSE_FOLDED,
  checkFocus,
  OPEN_FOLDED,
  OPENED,
  RUN_AXE,
} from './a11y-checks.js';
import { BOXES, checkLayout, type LayoutProblem } from './layout-checks.js';

/**
 * Visual check of every page: a real Chromium opens each page of the site, the dashboard and the
 * admin panel in light and dark theme, on a desktop and a phone, in English and Russian, and checks
 * the layout rules in `layout-checks.ts`. Pages are found by following links, so a new page is
 * covered without touching this file.
 *
 * `npm run test:visual`. A page that breaks a rule is saved as a screenshot in `visual-failures/`
 * (or `VISUAL_FAILURES`); with `VISUAL_SCREENSHOTS=<dir>` every page and variant is saved there, to
 * look at by eye.
 *
 * Two knobs keep a check of one change small (see docs/TESTING.md):
 * - `VISUAL_PAGES=<regex>` checks only the pages whose path matches (crawling still finds them all);
 * - `VISUAL_BASELINE=<dir>` (with `VISUAL_SCREENSHOTS`) keeps only the screenshots that differ from
 *   the same file in that folder, e.g. one saved before the change, and lists them in `changed.txt`.
 *   Screenshots show the hub as `manyplug.test`, not its random port, so unchanged pages match.
 */

const SHOTS = process.env.VISUAL_SCREENSHOTS;
const ONLY = process.env.VISUAL_PAGES ? new RegExp(process.env.VISUAL_PAGES) : undefined;
const BASELINE = process.env.VISUAL_BASELINE;
/** Pages that break a rule are always saved here (CI uploads the folder). */
const FAILED_SHOTS = process.env.VISUAL_FAILURES ?? 'visual-failures';
const VIEWPORTS = { desktop: { width: 1366, height: 900 }, phone: { width: 390, height: 844 } } as const;
const THEMES = ['light', 'dark'] as const;
const LANGS = ['en', 'ru'] as const;
/**
 * Variants checked side by side, each in its own browser context (`VISUAL_CONCURRENCY`, default up
 * to 4): the browser and the hub mostly wait on each other, so a few at once finish much sooner.
 */
const CONCURRENCY = Number(process.env.VISUAL_CONCURRENCY) || Math.min(4, availableParallelism());

/** Links that are not pages to look at. */
const SKIP =
  /^\/(assets|auth|logout|prefs|oauth|billing|mcp|api|\.well-known)\b|\.(xml|txt|json|png|svg|ico)$|^\/connect\/callback/;

/**
 * One page per shape of URL is enough: `/blog/a` and `/blog/b` share a template. Segments that look
 * like ids or slugs collapse into `*`, so `/app/accounts/acc_1` and `/services/gmail` each count once.
 */
function shape(url: string): string {
  const [path = '', query = ''] = url.split('?');
  const parts = path.split('/').filter(Boolean);
  // Fixed second-level pages of the app and the admin keep their names.
  const fixed = /^(app|admin)$/.test(parts[0] ?? '') ? 2 : 1;
  // A tab is another page; filters and periods are the same page with other numbers.
  const tab = new URLSearchParams(query).get('tab');
  return `/${parts.map((p, i) => (i < fixed ? p : '*')).join('/')}${tab ? `?tab=${tab}` : ''}`;
}

/**
 * The test hub listens on a random port that pages show (the MCP address and the like). Shown as a
 * fixed host in screenshots, so an unchanged page matches its baseline. Runs after the layout checks.
 */
const STABLE_HOST = `(() => {
  const host = location.host;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeValue.includes(host)) node.nodeValue = node.nodeValue.replaceAll(host, 'manyplug.test');
  }
  for (const field of document.querySelectorAll('input, textarea')) {
    if (field.value.includes(host)) field.value = field.value.replaceAll(host, 'manyplug.test');
  }
})()`;

/**
 * Whether two screenshots show the same thing. Chromium anti-aliases some edges a level or two
 * differently from run to run, so pixels count as different only past a small tolerance. PNGs are
 * decoded by a blank browser page, which saves an image library.
 */
const SAME_PIXELS = `async (a, b) => {
  const pixels = async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(0, 0, bitmap.width, bitmap.height);
  };
  const [x, y] = [await pixels(a), await pixels(b)];
  if (x.width !== y.width || x.height !== y.height) return false;
  for (let i = 0; i < x.data.length; i++) if (Math.abs(x.data[i] - y.data[i]) > 16) return false;
  return true;
}`;

async function samePicture(a: Buffer, b: Buffer): Promise<boolean> {
  if (a.equals(b)) return true;
  // One decoding page for all variants; kept as a promise so variants running side by side share it.
  decoder ??= browser.newPage();
  return (await (
    await decoder
  ).evaluate(
    `(${SAME_PIXELS})(${JSON.stringify(a.toString('base64'))}, ${JSON.stringify(b.toString('base64'))})`,
  )) as boolean;
}

interface Persona {
  name: string;
  cookies: [string, string][];
  /** Where crawling starts; links found there are followed (same origin only). */
  start: string[];
  /** Crawl only below these prefixes, so a persona does not re-check the public site. */
  within: RegExp;
}

let hub: TestHub;
const google = new FakeOidc();
let browser: Browser;
let decoder: Promise<Page> | undefined;
const personas: Persona[] = [];

async function seed(): Promise<void> {
  // The owner: admin with a second factor, two passkeys and a team.
  const owner = new TestBrowser(hub.baseUrl);
  await owner.login();
  await enableTotp(owner);
  const { csrf } = TestBrowser.hiddenInputs(await (await owner.request('/security')).text());
  const authenticator = new SoftwareAuthenticator(hub.baseUrl);
  for (const aaguid of ['fbfc3007-154e-4ecc-8c0b-6e020557d7bd', undefined]) {
    const options = await (await owner.request('/security/passkeys/options', { json: { csrf } })).json();
    await owner.request('/security/passkeys', {
      json: { csrf, response: authenticator.create(options as never, aaguid ? { aaguid } : {}) },
    });
  }
  // The admin panel's error list with an error group and its stack trace, not only the empty state.
  hub.services.ops.errors.capture(new Error('Upstream service timed out after 30 seconds'), {
    source: 'job',
    context: { job: 'status.sample' },
  });
  await hub.services.ops.errorStore.flush();
  const teams = TestBrowser.hiddenInputs(await (await owner.request('/app/teams')).text());
  await owner.request('/app/teams', { form: { ...teams, name: 'Acme sales' } });
  // A trigger and an AI key, so the lists render and not only the empty forms.
  const page = TestBrowser.hiddenInputs(await (await owner.request('/app/ai')).text());
  await owner.request('/app/ai', {
    form: {
      ...page,
      provider: 'openai',
      key: 'sk-visual-0123456789abcdef',
      label: 'Work OpenAI',
      dailyRuns: '200',
    },
  });
  // A second key the provider refused, so the key list shows its error line too.
  await owner.request('/app/ai', {
    form: {
      ...page,
      provider: 'anthropic',
      key: 'sk-ant-visual-0123456789abcdef',
      label: 'Old Anthropic',
      dailyRuns: '50',
    },
  });
  const refused = await hub.services.db.query.aiKeys.findFirst({
    where: (k, { eq }) => eq(k.label, 'Old Anthropic'),
  });
  if (refused)
    await hub.services.triggers.keys.recordRejected(
      refused.id,
      'Anthropic rejected the key (401): invalid x-api-key. Add a working key on the AI page.',
    );
  await owner.request('/app/triggers', {
    form: {
      ...page,
      name: 'Invoices',
      account: 'message:',
      text: 'invoice, receipt',
      do: 'check',
      task: 'Summarize it',
      dailyLimit: '200',
    },
  });
  // A mailbox whose sign-in broke, watched by a trigger: the trigger row says it cannot see it.
  const admin = (await hub.services.db.query.users.findFirst({
    where: (u, { eq }) => eq(u.email, ADMIN.email),
  }))!;
  // Another browser the owner is signed in to: Settings lists it with its own Sign out button.
  await hub.services.sessions.create(admin.id, {
    amr: ['fed', 'otp'],
    ip: '203.0.113.7',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
  });
  const [home] = await hub.services.users.ownedWorkspaces(admin.id);
  const mailbox = await hub.services.accounts.create(home!.id, {
    connectorId: 'gmail',
    name: 'work',
    label: 'Work mail',
    credentials: {},
  });
  await hub.services.accounts.markStatus(mailbox.id, 'needs_reauth', 'Token has been expired or revoked.');
  await hub.services.triggers.service.create(
    { kind: 'session', userId: admin.id, workspaceId: home!.id, scopes: [] },
    { name: 'Bank mail', when: 'mail', account: 'gmail:work', filter: { from: 'bank' }, do: 'check' },
  );
  // `HEAVY_USER=1`: the owner as a heavy user (dozens of accounts, triggers, a team of twenty…), to
  // check long lists and names by hand (docs/TESTING.md, «Тяжёлый пользователь»).
  if (process.env.HEAVY_USER) await owner.inVault(hub.services, () => growHeavyUser(hub));
  personas.push({
    name: 'owner',
    cookies: owner.cookieEntries(),
    start: ['/app', '/admin', '/admin/analytics?days=365', '/security', '/confirm'],
    within: /^\/(app|admin|security|confirm|connect)\b/,
  });

  // The status page with its components, day bars and an incident, not only "no data yet".
  await hub.services.ops.status.sample();
  await hub.services.db.insert(statusIncidents).values({
    id: 'inc_visual',
    component: 'messaging',
    status: 'down',
    detail: 'messenger_sessions: gateway is not running 1 of 1 sessions',
    startedAt: new Date(Date.now() - 3 * 3_600_000),
    endedAt: new Date(Date.now() - 3 * 3_600_000 + 12 * 60_000),
  });

  // Emergency switches in force (admin → System), after the status sample so /status keeps its look.
  await hub.services.switches.set({
    connectorId: 'gmail',
    action: 'send',
    mode: 'off',
    reason: 'Gmail answers 500 to every send since the 14:00 deploy',
    setBy: 'owner@example.com',
    expiresAt: new Date(Date.now() + 2 * 3_600_000),
  });
  await hub.services.switches.set({
    connectorId: 'telegram',
    mode: 'read_only',
    reason: 'Sessions in a ban loop',
    setBy: 'cli',
  });

  // A brand-new user: every empty state.
  const fresh = new TestBrowser(hub.baseUrl);
  const signedIn = await google.signIn(fresh, {
    sub: 'visual-fresh',
    email: 'new.user@example.com',
    name: 'New User',
  });
  expect(signedIn.status, 'new user sign-in').toBeLessThan(400);
  personas.push({
    name: 'new user',
    cookies: fresh.cookieEntries(),
    start: ['/app', '/security', '/confirm'],
    within: /^\/(app|security|confirm)\b/,
  });

  // A visitor: the public site and the sign-in pages.
  personas.push({
    name: 'visitor',
    cookies: [],
    start: [
      '/',
      '/login',
      '/signup',
      '/status',
      '/support',
      // The page a sign-in link from the mail opens.
      `/login/email/confirm?token=${await hub.services.emailLogins.create('visitor@example.com', '/app')}`,
      // The unsubscribe link of an optional email.
      `/email/unsubscribe?t=${await hub.services.emailPreferences.token(
        (await hub.services.db.query.users.findFirst({ where: (u, { eq }) => eq(u.email, ADMIN.email) }))!.id,
        'triggers',
      )}`,
    ],
    within: /^\/(?!app|admin|security|confirm)/,
  });
}

/**
 * Seeded cookies a variant does not inherit: the language it sets itself, and a flash note left over
 * from seeding (e.g. "Trigger created"), which would show on whichever page reads it first and make
 * screenshots differ between runs.
 */
const VARIANT_COOKIES = new Set(['ac_lang', 'ac_flash']);

async function contextFor(persona: Persona, lang: string, theme: string, viewport: keyof typeof VIEWPORTS) {
  const context = await browser.newContext({
    viewport: VIEWPORTS[viewport],
    colorScheme: theme as 'light' | 'dark',
    reducedMotion: 'reduce',
  });
  const url = new URL(hub.baseUrl);
  await context.addCookies(
    [
      ...persona.cookies.filter(([name]) => !VARIANT_COOKIES.has(name)),
      ['ac_lang', lang] as [string, string],
    ].map(([name, value]) => ({ name, value, domain: url.hostname, path: '/' })),
  );
  return context;
}

/** Follows links from the persona's start pages, one page per URL shape. */
async function crawl(context: BrowserContext, persona: Persona): Promise<string[]> {
  const page = await context.newPage();
  const seen = new Set<string>();
  const queue = [...persona.start];
  const pages: string[] = [];
  while (queue.length > 0 && pages.length < 120) {
    const path = queue.shift()!;
    const key = shape(path);
    // Start pages are always looked at (e.g. a year of analytics next to the default month).
    if (seen.has(key) && !persona.start.includes(path)) continue;
    seen.add(key);
    const response = await page.goto(hub.baseUrl + path);
    if (!response || response.status() >= 400 || !response.headers()['content-type']?.includes('text/html'))
      continue;
    const landed = new URL(page.url()).pathname;
    if (landed !== path.split('?')[0]) {
      // Redirected (e.g. to sign in): look at where it went only if it is ours to check.
      if (!persona.within.test(landed) || seen.has(shape(landed))) continue;
      seen.add(shape(landed));
    }
    pages.push(path);
    const links = await page.$$eval('a[href]', (as) => as.map((a) => a.getAttribute('href') ?? ''));
    for (const href of links) {
      if (!href.startsWith('/') || href.startsWith('//')) continue;
      const clean = href.split('#')[0]!;
      if (!clean || SKIP.test(clean) || !persona.within.test(clean)) continue;
      if (!seen.has(shape(clean))) queue.push(clean);
    }
  }
  await page.close();
  return pages;
}

interface Variant {
  lang: (typeof LANGS)[number];
  theme: (typeof THEMES)[number];
  viewport: keyof typeof VIEWPORTS;
}

/** Opens every page in one variant and returns its problems and the screenshots that changed. */
async function checkVariant(
  persona: Persona,
  pages: string[],
  { lang, theme, viewport }: Variant,
): Promise<{ problems: { key: string; detail: string }[]; changed: string[] }> {
  const problemsFound: { key: string; detail: string }[] = [];
  const changed: string[] = [];
  const context = await contextFor(persona, lang, theme, viewport);
  const page = await context.newPage();
  for (const path of pages) {
    await page.goto(hub.baseUrl + path, { waitUntil: 'load' });
    await page.evaluate('document.fonts.ready');
    const problems = (await page.evaluate(`(${checkLayout.toString()})(${JSON.stringify(BOXES)})`)) as (
      | LayoutProblem
      | A11yProblem
    )[];
    // Accessibility: contrast depends on the theme, the rest on the markup and the layout, so
    // English is enough (English and Russian share the templates). On a desktop the folded
    // parts and a dropdown menu are opened and checked too; on a phone the page as it opens
    // (its own layout: menu button, stacked tables, tap targets).
    if (lang === 'en') {
      // Evaluated, not a <script> tag, which the pages' CSP would block.
      await page.evaluate(AXE_SOURCE);
      const shown = (await page.evaluate(RUN_AXE)) as A11yProblem[];
      problems.push(...shown);
      if (viewport === 'desktop') {
        problems.push(...((await page.evaluate(`(${checkFocus.toString()})()`)) as A11yProblem[]));
        if (((await page.evaluate(OPEN_FOLDED)) as number) > 0) {
          const known = new Set(shown.map((p) => `${p.rule} ${p.where}`));
          const opened = [
            ...((await page.evaluate(RUN_AXE)) as A11yProblem[]),
            ...((await page.evaluate(
              `(${checkFocus.toString()})(${JSON.stringify(OPENED)})`,
            )) as A11yProblem[]),
          ];
          problems.push(
            ...opened
              .filter((p) => !known.has(`${p.rule} ${p.where}`))
              .map((p) => ({ ...p, detail: `when opened: ${p.detail}` })),
          );
          await page.evaluate(CLOSE_FOLDED);
        }
      }
    }
    for (const p of problems)
      problemsFound.push({ key: `${persona.name} ${path} ${p.rule}: ${p.where}`, detail: p.detail });
    const folder = SHOTS ?? (problems.length > 0 ? FAILED_SHOTS : undefined);
    if (folder) {
      const sub = persona.name.replace(/\W+/g, '-');
      const file = join(
        sub,
        `${path.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '') || 'home'}.${lang}.${theme}.${viewport}.png`,
      );
      await page.evaluate(STABLE_HOST);
      const shot = await page.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide' });
      const before = BASELINE && folder === SHOTS ? join(BASELINE, file) : undefined;
      if (!before || !existsSync(before) || !(await samePicture(shot, readFileSync(before)))) {
        mkdirSync(join(folder, sub), { recursive: true });
        writeFileSync(join(folder, file), shot);
        if (folder === SHOTS) changed.push(file);
      }
    }
  }
  await context.close();
  return { problems: problemsFound, changed };
}

/** Runs `work` over `items`, at most `limit` at a time; results keep the order of `items`. */
async function inPool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return results;
}

describe('every page keeps its layout', () => {
  beforeAll(async () => {
    await resetDatabase();
    // A mailer, so the sign-in pages offer the link by email as production does.
    hub = await startTestHub({ loginProviders: [google.provider], mailer: new MemoryMailer() });
    browser = await chromium.launch(
      process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {},
    );
    await seed();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await hub?.close();
  });

  it('in light and dark theme, on a desktop and a phone, in English and Russian', async () => {
    /** One entry per problem, with every variant it shows up in. */
    const failures = new Map<string, { detail: string; variants: string[] }>();
    /** Screenshots that differ from the baseline (all of them when there is none). */
    const changed: string[] = [];
    let checked = 0;
    for (const persona of personas) {
      const crawlContext = await contextFor(persona, 'en', 'light', 'desktop');
      const found = await crawl(crawlContext, persona);
      await crawlContext.close();
      expect(found.length, `${persona.name}: no pages found`).toBeGreaterThan(0);
      const pages = ONLY ? found.filter((path) => ONLY.test(path)) : found;
      checked += pages.length;
      const variants = LANGS.flatMap((lang) =>
        THEMES.flatMap((theme) =>
          (Object.keys(VIEWPORTS) as (keyof typeof VIEWPORTS)[]).map((viewport) => ({
            lang,
            theme,
            viewport,
          })),
        ),
      );
      // Variants run side by side in their own browser contexts; results are merged in the fixed
      // order above, so the report and `changed.txt` read the same whatever finished first.
      const results = await inPool(variants, CONCURRENCY, (variant) => checkVariant(persona, pages, variant));
      results.forEach((result, i) => {
        const { lang, theme, viewport } = variants[i]!;
        for (const { key, detail } of result.problems) {
          const entry = failures.get(key) ?? { detail, variants: [] };
          entry.variants.push(`${lang} ${theme} ${viewport}`);
          failures.set(key, entry);
        }
        changed.push(...result.changed);
      });
    }
    const report = [...failures].map(([key, f]) => `${key} — ${f.detail} [${f.variants.join(', ')}]`);
    if (ONLY) expect(checked, `VISUAL_PAGES=${ONLY.source} matches no page`).toBeGreaterThan(0);
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      writeFileSync(join(SHOTS, 'problems.txt'), `${report.join('\n')}\n`);
      writeFileSync(join(SHOTS, 'changed.txt'), `${changed.join('\n')}\n`);
    }
    expect(report, report.join('\n')).toEqual([]);
  }, 900_000);
});
