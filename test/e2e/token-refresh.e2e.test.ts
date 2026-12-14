import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import demo from '../../src/connectors/builtin/demo.js';
import { ConnectorRegistry } from '../../src/connectors/registry.js';
import type { Principal } from '../../src/core/principal.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from '../helpers.js';
import { FakeInternet } from './fake-internet.js';
import { FakeTaskboard } from './fakes/taskboard.js';
import { textOf } from './journey.js';

/**
 * What happens between the hub and a service's OAuth server and API when things go wrong: expired
 * tokens under a burst of calls, calls cancelled halfway through a refresh, a token endpoint that is
 * down or rate-limited, an API that answers 429. The service rotates refresh tokens strictly (an old
 * one dies on use), so any refresh race or lost token shows up as an account that stops working.
 * Only the internet is fake.
 */
describe('token refresh and service limits', () => {
  let internet: FakeInternet;
  let taskboard: FakeTaskboard;
  let hub: TestHub;
  let browser: TestBrowser;
  let principal: Principal;
  let restore: (() => void)[] = [];

  beforeAll(async () => {
    await resetDatabase();
  });

  beforeEach(async () => {
    await hub?.close();
    for (const undo of restore) undo();
    restore = [];
    internet = new FakeInternet();
    taskboard = new FakeTaskboard().install(internet);
    hub = await startTestHub({
      internet,
      seed: false,
      connectors: new ConnectorRegistry().register(demo).register(taskboard.connector()),
      env: taskboard.env,
    });
    browser = new TestBrowser(hub.baseUrl, internet.fetch);
    expect((await browser.login()).status).toBe(303);
    const user = (await hub.services.db.query.users.findFirst())!;
    const workspace = (await hub.services.db.query.workspaces.findFirst())!;
    principal = { kind: 'session', userId: user.id, workspaceId: workspace.id, scopes: ['mcp', 'api'] };
    const start = await browser.request('/connect/taskboard?label=Work');
    expect(start.status).toBe(302);
    const { code, state } = taskboard.approve(start.headers.get('location')!);
    const callback = await browser.request(`/connect/callback?code=${code}&state=${state}`);
    expect(callback.status).toBe(200);
    taskboard.refreshCalls = 0;
    internet.clear();
  });

  afterAll(async () => {
    await hub?.close();
  });

  /** A call from the user's AI app (inside a request that opens their vault). */
  function callMe(signal?: AbortSignal) {
    return browser.inVault(hub.services, async () => {
      const catalog = await hub.services.hub.getCatalog(principal);
      return hub.services.hub.callTool(principal, catalog, 'taskboard_me', {}, signal ? { signal } : {});
    });
  }

  const tokenRequests = () => internet.requestsTo(taskboard.authHost, '/token').length;
  const apiRequests = () => internet.requestsTo(taskboard.apiHost, '/v1/me').length;
  const accountStatus = async () => (await hub.services.accounts.list(principal.workspaceId))[0]!.status;

  it('refreshes once for a burst of calls on an expired token and keeps the rotated refresh token', async () => {
    taskboard.expireAccessTokens();
    const results = await Promise.all(Array.from({ length: 8 }, () => callMe()));
    for (const result of results) expect(result.isError, textOf(result)).toBeFalsy();
    expect(taskboard.refreshCalls).toBe(1);

    // The new refresh token was stored: the next expiry is refreshed with it, not with the dead one.
    taskboard.expireAccessTokens();
    expect((await callMe()).isError).toBeFalsy();
    expect(taskboard.refreshCalls).toBe(2);
    expect(taskboard.refused).toBe(0);
  });

  it('a call cancelled during a refresh neither fails the others nor loses the new refresh token', async () => {
    taskboard.expireAccessTokens();
    restore.push(
      internet.intercept(taskboard.authHost, async (request, forward) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return forward(request);
      }),
    );
    const cancelled = new AbortController();
    const first = callMe(cancelled.signal);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = callMe();
    cancelled.abort();
    expect((await first).isError).toBe(true);
    const other = await second;
    expect(other.isError, textOf(other)).toBeFalsy();
    await hub.services.tokens.settle();

    taskboard.expireAccessTokens();
    const later = await callMe();
    expect(later.isError, textOf(later)).toBeFalsy();
    expect(taskboard.refused).toBe(0);
    expect(await accountStatus()).toBe('active');
  });

  it('rides out a token endpoint outage while the current access token still works', async () => {
    // Tokens that live one minute are always inside the refresh margin: every call wants a refresh.
    taskboard.accessTokenTtl = 60;
    taskboard.expireAccessTokens();
    expect((await callMe()).isError).toBeFalsy();
    const before = tokenRequests();
    restore.push(
      internet.intercept(taskboard.authHost, () =>
        Response.json(
          { error: 'temporarily_unavailable' },
          { status: 503, headers: { 'retry-after': '30' } },
        ),
      ),
    );
    for (let i = 0; i < 3; i++) {
      const result = await callMe();
      expect(result.isError, textOf(result)).toBeFalsy();
    }
    // One attempt, then the hub waits as the service asked instead of asking on every call.
    expect(tokenRequests() - before).toBe(1);
    expect(await accountStatus()).toBe('active');
  });

  it('says honestly when a token cannot be refreshed right now, without a storm or a reconnect', async () => {
    taskboard.expireAccessTokens();
    restore.push(
      internet.intercept(taskboard.authHost, () =>
        Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': '60' } }),
      ),
    );
    const failed = await callMe();
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toMatch(/Retry after (59|60) s/);
    expect(textOf(failed)).not.toMatch(/sign in again|reconnect/i);
    const again = await callMe();
    expect(again.isError).toBe(true);
    expect(textOf(again)).toMatch(/Retry after \d+ s/);
    expect(tokenRequests()).toBe(1);
    expect(await accountStatus()).toBe('active');
  });

  it('waits as long as the API asks after a 429 instead of calling it again', async () => {
    restore.push(
      internet.intercept(taskboard.apiHost, () =>
        Response.json({ message: 'Too many requests' }, { status: 429, headers: { 'retry-after': '30' } }),
      ),
    );
    const limited = await callMe();
    expect(limited.isError).toBe(true);
    expect(textOf(limited)).toMatch(/Retry after 30 s/);
    expect(apiRequests()).toBe(1);

    // The next calls do not reach the service before the wait is over, and say how long is left.
    const results = await Promise.all([callMe(), callMe(), callMe()]);
    for (const result of results) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/asked .* to wait.*Retry after (29|30) s/s);
    }
    expect(apiRequests()).toBe(1);
    expect(await accountStatus()).toBe('active');
  });

  it('backs off on a 429 without Retry-After instead of retrying at every layer', async () => {
    restore.push(
      internet.intercept(taskboard.apiHost, () => Response.json({ message: 'slow down' }, { status: 429 })),
    );
    const limited = await callMe();
    expect(limited.isError).toBe(true);
    expect(apiRequests()).toBeLessThanOrEqual(2);
  });
});
