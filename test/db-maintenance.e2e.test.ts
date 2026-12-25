import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Principal } from '../src/core/principal.js';
import { isDatabaseUnavailable } from '../src/db/errors.js';
import { JobQueue } from '../src/jobs/queue.js';
import { createLogger } from '../src/logger.js';
import { FaultProxy } from './fault-proxy.js';
import { resetDatabase, startTestHub, TEST_DATABASE_URL, TestBrowser, type TestHub } from './helpers.js';

/**
 * Planned maintenance of a managed Postgres (Render): every connection is dropped mid-transaction,
 * the server restarts and answers "starting up" for a while, it comes back on a new host, accepts
 * no changes for a time (read-only), or has no free connection slots. The hub has to ride all of
 * it out by itself: honest "try again later" answers, a status page that says what is going on,
 * nothing lost or done twice, and everything working again afterwards without a restart.
 * See docs/OPERATIONS.md ("Обслуживание базы").
 */
describe('database maintenance', () => {
  const dbName = new URL(TEST_DATABASE_URL).pathname.slice(1);
  const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  let proxy: FaultProxy;
  let hub: TestHub;
  let token: string;
  let principal: Principal;

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Drops every open connection, like a restart or failover does, and lets new ones in again. */
  const dropConnections = async () => {
    proxy.cut();
    await pause(100); // the pool notices its dead connections
    proxy.restore();
  };
  const setReadOnly = (on: boolean) =>
    admin.query(
      on
        ? `alter database "${dbName}" set default_transaction_read_only = on`
        : `alter database "${dbName}" reset default_transaction_read_only`,
    );

  const mcp = (body: unknown) =>
    fetch(hub.mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    });
  const toolsList = () => mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const status = async () =>
    (await (await fetch(`${hub.baseUrl}/status.json`)).json()) as {
      status: string;
      components: { id: string; status: string }[];
      incidents: { component: string; status: string; endedAt: string | null }[];
    };
  const readyz = async () => {
    const response = await fetch(`${hub.baseUrl}/readyz`);
    return { code: response.status, body: (await response.json()) as { checks: Record<string, string> } };
  };

  beforeAll(async () => {
    await resetDatabase();
    proxy = await FaultProxy.start(TEST_DATABASE_URL);
    hub = await startTestHub({ databaseUrl: proxy.url(TEST_DATABASE_URL) });
    const user = (await hub.services.db.query.users.findFirst())!;
    const workspace = (await hub.services.db.query.workspaces.findFirst())!;
    principal = { kind: 'api_token', userId: user.id, workspaceId: workspace.id, scopes: ['mcp'] };
    ({ token } = await hub.services.apiTokens.create({
      scopes: ['mcp', 'api'],
      workspaceId: workspace.id,
      userId: user.id,
      name: 'ai',
    }));
  });

  beforeEach(() => proxy.restore());

  afterAll(async () => {
    await setReadOnly(false);
    await admin.end();
    proxy?.restore();
    await hub?.close();
    await proxy?.close();
  });

  it('rolls back a transaction cut by a restart: nothing half-written, nothing to undo', async () => {
    const { pool } = hub.services.database;
    await pool.query('create table if not exists maintenance_probe (n int)');
    const client = await pool.connect();
    client.on('error', () => {}); // a checked-out client reports the cut as an event too
    await client.query('begin');
    await client.query('insert into maintenance_probe values (1)');
    const cut = client.query('select pg_sleep(5)').catch((e: unknown) => e);
    await pause(100);
    proxy.cut();
    expect(isDatabaseUnavailable(await cut)).toBe(true);
    client.release(true);
    proxy.restore();
    const { rows } = await admin.query('select count(*)::int as n from maintenance_probe');
    expect(rows[0].n).toBe(0);
  });

  it('answers "try again later" while the server restarts, and works again once it is up', async () => {
    const catalog = await hub.services.hub.getCatalog(principal);
    proxy.cut();
    proxy.answer({ code: '57P03', message: 'the database system is starting up' });

    const down = await toolsList();
    expect(down.status).toBe(503);
    expect(down.headers.get('retry-after')).toBe('30');
    const call = await hub.services.hub.callTool(principal, catalog, 'demo_echo', { message: 'x' });
    expect(call.isError).toBe(true);
    expect((call.content[0] as { text: string }).text).toMatch(/could not reach its database/);
    expect((await readyz()).code).toBe(503);
    expect((await status()).components.find((c) => c.id === 'database')?.status).toBe('down');

    proxy.restore();
    expect((await toolsList()).status).toBe(200);
    const again = await hub.services.hub.callTool(principal, catalog, 'demo_echo', { message: 'back' });
    expect(again.isError).toBeFalsy();
  });

  it('answers "try again later" when every connection slot is taken (too many clients)', async () => {
    proxy.cut();
    proxy.answer({ code: '53300', message: 'sorry, too many clients already' });

    expect((await toolsList()).status).toBe(503);
    const refresh = await fetch(`${hub.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'x',
        client_id: 'c',
      }).toString(),
    });
    expect(refresh.status).toBe(503);
    expect(await refresh.json()).toMatchObject({ error: 'temporarily_unavailable' });
    const page = await fetch(`${hub.baseUrl}/login`, { headers: { accept: 'text/html' } });
    expect(page.status).toBeLessThan(500);

    proxy.restore();
    expect((await toolsList()).status).toBe(200);
  });

  it('follows the database to a new host (failover) without a restart', async () => {
    const standby = await FaultProxy.start(TEST_DATABASE_URL);
    try {
      // Same database, another address: new connections must go there, old ones are gone.
      proxy.retarget(standby.url(TEST_DATABASE_URL));
      await dropConnections();
      expect((await toolsList()).status).toBe(200);
      standby.cut();
      expect((await toolsList()).status).toBe(503);
    } finally {
      proxy.retarget(TEST_DATABASE_URL);
      await standby.close();
      await dropConnections();
    }
    expect((await toolsList()).status).toBe(200);
  });

  it('while read-only: reads work, changes get "try again later", and the status page says so', async () => {
    await setReadOnly(true);
    await dropConnections();
    try {
      // Reading still works: the AI sees its tools and can read.
      expect((await toolsList()).status).toBe(200);

      // A change answers 503 "unavailable", not an internal error.
      const account = (await hub.services.db.query.accounts.findFirst())!;
      const patch = await fetch(`${hub.baseUrl}/api/v1/accounts/${account.id}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Renamed' }),
      });
      expect(patch.status).toBe(503);
      expect(patch.headers.get('retry-after')).toBe('30');
      expect(((await patch.json()) as { error: { code: string } }).error.code).toBe('unavailable');

      // Signing in records a session: the "back in a moment" page, not an error page.
      const browser = new TestBrowser(hub.baseUrl);
      const login = await browser.login();
      expect(login.status).toBe(503);

      // An AI action that records something gets the honest temporary answer.
      const catalog = await hub.services.hub.getCatalog(principal);
      const rename = await hub.services.hub.callTool(principal, catalog, 'manyplug_update_account', {
        account: `${account.connectorId}:${account.name}`,
        label: 'Renamed',
      });
      expect(rename.isError).toBe(true);
      const text = (rename.content[0] as { text: string }).text;
      expect(text).toMatch(/database/);
      expect(text).not.toMatch(/Internal error/);

      // /readyz keeps the instance in rotation (reads work) but names the problem (after its
      // 2-second cache of the earlier outage).
      await pause(2_100);
      const ready = await readyz();
      expect(ready.code).toBe(200);
      expect(ready.body.checks.database).toBe('degraded');
      const page = await status();
      expect(page.components.find((c) => c.id === 'database')?.status).toBe('degraded');
      expect(page.incidents[0]).toMatchObject({ component: 'database', status: 'degraded', endedAt: null });
    } finally {
      await setReadOnly(false);
      await dropConnections();
    }

    // Writable again: the same change goes through, the status page is back to its records.
    const account = (await hub.services.db.query.accounts.findFirst())!;
    const patch = await fetch(`${hub.baseUrl}/api/v1/accounts/${account.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Renamed' }),
    });
    expect(patch.status).toBe(200);
    const page = await status();
    expect(page.incidents.some((i) => i.component === 'database' && i.endedAt === null)).toBe(false);
  });
});

describe('background jobs through database maintenance', () => {
  it('reconnect by themselves and run what was queued, once', async () => {
    await resetDatabase();
    const proxy = await FaultProxy.start(TEST_DATABASE_URL);
    const runs: number[] = [];
    const queue = new JobQueue({
      connectionString: proxy.url(TEST_DATABASE_URL),
      logger: createLogger({ level: 'silent' }),
      pollingIntervalSeconds: 1,
      retryDelaySeconds: 1,
      backstopSeconds: 2,
    });
    queue.register<{ n: number }>({
      name: 'test.record',
      description: 'Records its input',
      run: async (data) => {
        runs.push(data.n);
      },
    });
    try {
      await queue.start();
      await queue.send('test.record', { n: 1 });
      await expect.poll(() => runs, { timeout: 10_000 }).toEqual([1]);

      // The restart: connections dropped, then "starting up" for a while.
      proxy.cut();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      proxy.restore();
      proxy.answer({ code: '57P03', message: 'the database system is starting up' });
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      proxy.restore();

      await queue.send('test.record', { n: 2 });
      await expect.poll(() => runs, { timeout: 15_000 }).toEqual([1, 2]);
    } finally {
      await queue.stop();
      await proxy.close();
    }
  }, 40_000);
});
