import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser } from '../src/core/identity.js';
import { hashToken } from '../src/lib/crypto.js';
import { translator } from '../src/web/i18n.js';
import { ADMIN, resetDatabase, startTestHub, TestBrowser, type TestHub } from './helpers.js';

/**
 * Browser sessions as the user manages them on Settings (one browser, every other one) and as the
 * admin ends them (a new password, "sign out everywhere"). AI apps are a separate connection: ending
 * sessions leaves them, revoking access ends them too.
 */
describe('signed-in browsers', () => {
  let hub: TestHub;
  // Test hubs speak Russian by default.
  const t = translator('ru');

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub();
  });

  afterAll(async () => {
    await hub?.close();
  });

  const owner = async () =>
    (await hub.services.db.query.users.findFirst({ where: (u, { eq }) => eq(u.email, ADMIN.email) }))!;

  async function signedIn(userAgent: string): Promise<TestBrowser> {
    const browser = new TestBrowser(hub.baseUrl);
    browser.headers['user-agent'] = userAgent;
    expect((await browser.login()).status).toBe(303);
    return browser;
  }

  const settings = async (browser: TestBrowser) => {
    const response = await browser.request('/app/settings');
    expect(response.status).toBe(200);
    return response.text();
  };

  /** The forms that end one session: the session id of each, in page order. */
  const endForms = (html: string) =>
    [...html.matchAll(/name="session" value="([0-9a-f]{64})"/g)].map((m) => m[1]!);

  const sessionOf = (browser: TestBrowser) => hashToken(browser.cookie('ac_session')!);

  /** Whether the browser is still signed in. */
  const signedInStill = async (browser: TestBrowser) =>
    (await browser.request('/app/settings')).status === 200;

  it('signs one other browser out, never this one or someone else’s', async () => {
    const laptop = await signedIn(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/140.0.0.0 Safari/537.36',
    );
    const phone = await signedIn(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1',
    );
    const html = await settings(laptop);
    // Every browser but this one has its own Sign out button.
    expect(endForms(html)).toEqual([sessionOf(phone)]);
    const { csrf } = TestBrowser.hiddenInputs(html);

    // Someone else's session is not the user's to end, and this browser's is ended by Sign out.
    const { user: stranger } = await createUser(hub.services.db, { email: 'stranger@example.com' });
    const strangerToken = await hub.services.sessions.create(stranger.id, { amr: ['fed'] });
    for (const session of [hashToken(strangerToken), sessionOf(laptop)]) {
      const response = await laptop.request('/app/settings/sessions/end', { form: { csrf: csrf!, session } });
      expect(response.status).toBe(303);
    }
    expect(await hub.services.sessions.get(strangerToken)).toBeDefined();
    expect(await signedInStill(laptop)).toBe(true);
    // Not a session id at all: refused as invalid input.
    await laptop.request('/app/settings/sessions/end', { form: { csrf: csrf!, session: '../x' } });
    expect(await (await laptop.request('/app/settings')).text()).toContain('class="notice bad"');

    const ended = await laptop.request('/app/settings/sessions/end', {
      form: { csrf: csrf!, session: sessionOf(phone) },
    });
    expect(ended.status).toBe(303);
    expect(await settings(laptop)).toContain(t('app.flash.sessionEnded'));
    expect(await signedInStill(phone)).toBe(false);
    expect(endForms(await settings(laptop))).toEqual([]);

    // Without the form token nothing happens.
    const tablet = await signedIn('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0');
    const forged = await laptop.request('/app/settings/sessions/end', {
      form: { csrf: 'x'.repeat(32), session: sessionOf(tablet) },
    });
    expect(forged.status).toBe(403);
    expect(await signedInStill(tablet)).toBe(true);
  });

  it('signs out everywhere else but keeps this browser and the AI apps', async () => {
    const here = await signedIn('Mozilla/5.0 (Macintosh) Chrome/140.0.0.0');
    const other = await signedIn('Mozilla/5.0 (Windows NT 10.0) Firefox/140.0');
    const app = await connectApp(here);
    const html = await settings(here);
    expect(html).toContain(t('app.settings.sessionsHint'));
    const { csrf } = TestBrowser.hiddenInputs(html);
    expect((await here.request('/app/settings/sessions/others', { form: { csrf: csrf! } })).status).toBe(303);
    expect(await signedInStill(here)).toBe(true);
    expect(await signedInStill(other)).toBe(false);
    expect(await mcpStatus(app)).not.toBe(401);
  });

  it('signs the user out everywhere when the admin sets a new password', async () => {
    const user = await owner();
    const browser = await signedIn('Mozilla/5.0 (Macintosh) Chrome/140.0.0.0');
    // A sign-in half way through (password accepted, second factor due) is dropped as well.
    await hub.services.pendingLogins.create(user.id, ['pwd']);
    const app = await connectApp(browser);

    const ended = await hub.services.users.changePassword(user.id, 'a-new-and-long-passphrase');
    expect(ended).toBeGreaterThan(0);
    expect(await signedInStill(browser)).toBe(false);
    const { rows } = await hub.services.database.pool.query(
      'SELECT 1 FROM pending_logins WHERE user_id = $1',
      [user.id],
    );
    expect(rows).toEqual([]);
    // Apps are not sessions: the admin's "sign out everywhere" is what ends those.
    expect(await mcpStatus(app)).not.toBe(401);

    const fresh = new TestBrowser(hub.baseUrl);
    expect((await fresh.login(ADMIN.email, ADMIN.password)).status).toBe(400);
    expect((await fresh.login(ADMIN.email, 'a-new-and-long-passphrase')).status).toBe(303);
    expect(await hub.services.users.revokeAccess(user.id)).toMatchObject({
      sessions: 1,
      apps: expect.any(Number),
    });
    expect(await signedInStill(fresh)).toBe(false);
    expect(await mcpStatus(app)).toBe(401);
    await hub.services.users.changePassword(user.id, ADMIN.password);
  });

  // --- helpers ----------------------------------------------------------------

  const verifier = 'v'.repeat(64);

  /** Connects a public OAuth client through the browser; returns its access token. */
  async function connectApp(browser: TestBrowser): Promise<string> {
    const redirectUri = 'https://app.example/cb';
    const registration = (await (
      await fetch(`${hub.baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
      })
    ).json()) as { client_id: string };
    const url = new URL('/oauth/authorize', hub.baseUrl);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: registration.client_id,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource: hub.mcpUrl,
    }).toString();
    const code = (await browser.authorize(url)).searchParams.get('code')!;
    const token = await fetch(`${hub.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: registration.client_id,
        redirect_uri: redirectUri,
      }),
    });
    expect(token.status).toBe(200);
    return ((await token.json()) as { access_token: string }).access_token;
  }

  async function mcpStatus(accessToken: string): Promise<number> {
    const response = await fetch(hub.mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: '{}',
    });
    return response.status;
  }
});
