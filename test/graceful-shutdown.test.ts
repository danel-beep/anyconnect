import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { messengerAccounts } from '../src/db/schema.js';
import { HttpDrain, runShutdown } from '../src/ops/lifecycle.js';
import { registryWithFakeChat } from './fake-messenger.js';
import { resetDatabase, startTestHub, type TestHub } from './helpers.js';

/**
 * What a deploy does to a running instance: SIGTERM → answer what is in flight (refusing new
 * connections), end long waits early, then stop background work and close the pool, all within a
 * budget under the platform's kill delay. docs/OPERATIONS.md, «Деплой без простоя».
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A GET over its own keep-alive connection: status, body and the connection header. */
function get(port: number, path: string, agentKeepAlive = false) {
  return new Promise<{ status: number; body: string; connection: string | undefined }>((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, headers: agentKeepAlive ? { connection: 'keep-alive' } : {} },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body,
            connection: res.headers.connection as string | undefined,
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function startServer() {
  const app = new Hono();
  app.get('/fast', (c) => c.text('fast'));
  app.get('/slow', async (c) => {
    await sleep(400);
    return c.text('slow done');
  });
  // Streamed like an MCP call with progress heartbeats: the handler returns at once, the body
  // keeps coming.
  app.get('/stream', () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        for (let i = 0; i < 3; i++) {
          controller.enqueue(encoder.encode(`event ${i}\n`));
          await sleep(150);
        }
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  });
  app.get('/forever', async (c) => {
    await sleep(60_000);
    return c.text('never');
  });
  return new Promise<{ port: number; drain: HttpDrain }>((resolve) => {
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info: AddressInfo) =>
      resolve({ port: info.port, drain }),
    );
    const drain = new HttpDrain(server);
  });
}

describe('HTTP drain', () => {
  it('finishes answers in flight, streamed ones to the last byte, and refuses new connections', async () => {
    const { port, drain } = await startServer();
    const slow = get(port, '/slow');
    const stream = get(port, '/stream');
    await sleep(50);
    expect(drain.inFlight).toBe(2);
    const started = Date.now();
    const closing = drain.close(5_000);
    await sleep(20);
    await expect(get(port, '/fast')).rejects.toThrow(/ECONNREFUSED|ECONNRESET/);
    expect(await slow).toMatchObject({ status: 200, body: 'slow done', connection: 'close' });
    expect((await stream).body).toBe('event 0\nevent 1\nevent 2\n');
    expect(await closing).toEqual({ drained: true, left: 0 });
    // It waited for the answers, not for the time limit.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('cuts what is still running when the time is up', async () => {
    const { port, drain } = await startServer();
    const forever = get(port, '/forever').catch((error: Error) => error);
    await sleep(50);
    const started = Date.now();
    expect(await drain.close(200)).toEqual({ drained: false, left: 1 });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(await forever).toBeInstanceOf(Error);
  });

  it('closes at once when nothing is in flight, idle keep-alive connections included', async () => {
    const { port, drain } = await startServer();
    expect((await get(port, '/fast', true)).status).toBe(200);
    const started = Date.now();
    expect(await drain.close(5_000)).toEqual({ drained: true, left: 0 });
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('shutdown steps', () => {
  it('runs every step in order with the time left, even after one fails, then exits 0', async () => {
    const order: string[] = [];
    const errors: string[] = [];
    const exits: number[] = [];
    await runShutdown({
      budgetMs: 5_000,
      exit: (code) => exits.push(code),
      onStepError: (step) => errors.push(step),
      steps: [
        {
          name: 'http',
          run: async (remaining) => {
            order.push(`http ${remaining > 4_000}`);
          },
        },
        {
          name: 'gateway',
          run: async () => {
            order.push('gateway');
            throw new Error('boom');
          },
        },
        { name: 'services', run: async () => order.push('services') },
      ],
    });
    expect(order).toEqual(['http true', 'gateway', 'services']);
    expect(errors).toEqual(['gateway']);
    expect(exits).toEqual([0]);
  });

  it('exits 1 when the budget runs out before the steps end', async () => {
    const exits: number[] = [];
    void runShutdown({
      budgetMs: 100,
      exit: (code) => exits.push(code),
      onStepError: () => {},
      steps: [{ name: 'stuck', run: () => sleep(400) }],
    });
    await sleep(200);
    expect(exits).toEqual([1]);
    await sleep(300);
    // The step that ended late does not exit a second time with a success.
    expect(exits).toEqual([1]);
  });
});

describe('a hub that starts shutting down', () => {
  let hub: TestHub;
  let accountId: string;

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({
      connectors: (deps) => registryWithFakeChat(deps),
      seed: false,
      env: { TRIGGERS_MAIL_POLL_SECONDS: '1' },
    });
    const workspaceId = (await hub.services.db.query.workspaces.findFirst())!.id;
    accountId = (
      await hub.services.accounts.create(workspaceId, {
        connectorId: 'fakechat',
        name: 'main',
        label: 'Main',
        credentials: {},
      })
    ).id;
    await hub.services.messaging.accounts.setState(accountId, { state: 'online' });
    // Online counts only while a gateway holds the session's lease.
    await hub.services.db
      .update(messengerAccounts)
      .set({ leaseOwner: 'gw', leaseExpiresAt: new Date(Date.now() + 120_000) })
      .where(eq(messengerAccounts.accountId, accountId));
  });

  afterAll(async () => {
    await hub?.close();
  });

  it('stops the mail and calendar polls by telling a pass in progress to wrap up', async () => {
    const { triggers } = hub.services;
    const seen: AbortSignal[] = [];
    const scan = vi.spyOn(triggers.engine, 'scanAll').mockImplementation(async (_source, options) => {
      const signal = options.signal!;
      seen.push(signal);
      // A slow mailbox: the pass ends only when it is told to.
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    try {
      triggers.start();
      await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0), { timeout: 5_000 });
      const started = Date.now();
      await triggers.stop();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(seen.every((signal) => signal.aborted)).toBe(true);
    } finally {
      scan.mockRestore();
    }
  });

  it('ends waits for replies early with their usual answer and says it is draining', async () => {
    const messaging = hub.services.messaging.service.forAccount(accountId);
    expect(await messaging.session()).toMatchObject({ state: 'online' });
    expect((await fetch(`${hub.baseUrl}/healthz`)).status).toBe(200);
    const started = Date.now();
    const waiting = messaging.waitForMessages({ timeoutMs: 20_000, includeOwn: false, limit: 5 });
    await sleep(150);

    hub.services.ops.lifecycle.beginShutdown();

    const answer = await waiting;
    expect(answer.messages).toEqual([]);
    expect(answer.cursor).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5_000);
    // A wait that starts now answers at once too.
    const late = await messaging.waitForMessages({ timeoutMs: 20_000, includeOwn: false, limit: 5 });
    expect(late.waitedMs).toBeLessThan(2_000);

    const health = await fetch(`${hub.baseUrl}/healthz`);
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({ status: 'draining' });
    expect((await fetch(`${hub.baseUrl}/readyz`)).status).toBe(503);
  });
});
