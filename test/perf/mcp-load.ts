import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { sha256Base64Url } from '../../src/lib/crypto.js';
import { FakeInternet } from '../e2e/fake-internet.js';
import { startTestHub, type TestHub } from '../helpers.js';

/**
 * Many AI apps on one hub at once, the way Claude and ChatGPT talk to it: every user signed in over
 * OAuth (authorization code + PKCE, the production code path), each "chat" a stateless MCP session
 * (`initialize`, `tools/list`, then tool calls) against services in the fake internet. Used by
 * `npm run load:mcp` (numbers for a person, docs/TESTING.md "Нагрузка на MCP") and by
 * `mcp-load.test.ts` (a small run that guards against regressions).
 */

export interface LoadOptions {
  /** Users, each with its own workspace, OAuth grant and `accounts` Todoist accounts. */
  users: number;
  accountsPerUser: number;
  /** AI apps talking at the same moment (each runs one chat after another). */
  concurrency: number;
  /** How long the measured phase runs; a warm-up of a fifth of it (≥1 s) comes first. */
  durationMs: number;
  /** How long the fake service takes to answer, like a real API over the internet. */
  upstreamMs: number;
  /** Share of chats whose app gives up in the middle of a tool call (closed tab, timeout). */
  abortShare: number;
  /** Postgres connections of the hub (production: DATABASE_POOL_MAX, default 10). */
  poolMax: number;
  databaseUrl?: string;
  /** Progress lines while it runs. */
  log?: (line: string) => void;
}

export const LOAD_DEFAULTS: LoadOptions = {
  users: 1000,
  accountsPerUser: 2,
  concurrency: 200,
  durationMs: 30_000,
  upstreamMs: 80,
  abortShare: 0.05,
  poolMax: 10,
};

export interface Latency {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface MemorySample {
  heapUsedMb: number;
  rssMb: number;
  externalMb: number;
  /** Timers, sockets and other handles keeping the event loop alive. */
  handles: number;
}

export interface LoadReport {
  options: Omit<LoadOptions, 'log' | 'databaseUrl'>;
  seedMs: number;
  chats: number;
  requestsPerSecond: number;
  latency: Record<string, Latency>;
  /** HTTP status (or `network`) of every response that was not a plain success, by kind. */
  failures: Record<string, number>;
  /** Tool calls answered with `isError` (the service or a limit said no), by first line of the text. */
  toolErrors: Record<string, number>;
  pool: { max: number; peakInUse: number; peakWaiting: number; waitedShare: number };
  /** Statements the database got per request kind (median over the run). */
  queriesPerRequest: Record<string, number>;
  memory: { start: MemorySample; afterWarmup: MemorySample; end: MemorySample; settled: MemorySample };
  /** Heap growth between the end of the warm-up and the settled end, per thousand chats. */
  heapGrowthPerThousandChatsMb: number;
}

const PROTOCOL = '2025-06-18';
const REDIRECT_URI = 'https://load.example/callback';

interface LoadUser {
  token: string;
  accountNames: string[];
}

/** A fake Todoist: what the AI's tool calls reach, answering after `delayMs`. */
function fakeTodoist(internet: FakeInternet, delayMs: number) {
  const tasks = Array.from({ length: 12 }, (_, i) => ({
    id: `t${i}`,
    content: `Task ${i}: follow up with the design review`,
    description: 'Notes '.repeat(20),
    project_id: 'p1',
    due: { string: 'tomorrow', date: '2026-12-12' },
    priority: (i % 4) + 1,
    labels: ['work'],
    checked: false,
  }));
  internet.serve('api.todoist.com', async (request) => {
    await sleep(delayMs);
    const path = new URL(request.url).pathname.replace('/api/v1', '');
    if (path === '/user') return Response.json({ email: 'load@example.com' });
    if (path === '/projects')
      return Response.json({ results: [{ id: 'p1', name: 'Inbox' }], next_cursor: null });
    if (path === '/tasks/filter') return Response.json({ results: tasks, next_cursor: null });
    return Response.json({ error: 'not found' }, { status: 404 });
  });
}

/** Users, their accounts and OAuth tokens, through the same services sign-up and consent use. */
async function seedUsers(hub: TestHub, options: LoadOptions): Promise<LoadUser[]> {
  const s = hub.services;
  const client = (await s.clients.register({
    client_name: 'Load test app',
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  })) as { client_id: string };
  const seedOne = async (i: number): Promise<LoadUser> => {
    const { user } = await s.users.signInEmail(`load${i}@example.com`);
    const workspace = (await s.users.personalWorkspace(user.id))!;
    const accountNames: string[] = [];
    for (let a = 0; a < options.accountsPerUser; a++) {
      const account = await s.accounts.create(workspace.id, {
        connectorId: 'todoist',
        label: a === 0 ? 'Work' : `Home ${a}`,
        credentials: { token: `todoist-token-${i}-${a}` },
      });
      accountNames.push(account.name);
    }
    const verifier = randomBytes(32).toString('base64url');
    const validation = await s.oauth.validateAuthorizationRequest({
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: sha256Base64Url(verifier),
      code_challenge_method: 'S256',
      scope: 'mcp offline_access',
      resource: hub.mcpUrl,
    });
    if (validation.kind !== 'ok') throw new Error(`authorization request refused: ${validation.kind}`);
    const location = await s.oauth.approve(validation.request, user.id, workspace.id);
    const code = new URL(location).searchParams.get('code')!;
    const tokens = await s.oauth.token({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
    });
    return { token: tokens.access_token, accountNames };
  };
  const users: LoadUser[] = [];
  for (let i = 0; i < options.users; i += 20) {
    const batch = Array.from({ length: Math.min(20, options.users - i) }, (_, k) => seedOne(i + k));
    users.push(...(await Promise.all(batch)));
  }
  return users;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

function summarize(values: number[]): Latency {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    count: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted.at(-1) ?? 0),
  };
}

function memorySample(): MemorySample {
  const m = process.memoryUsage();
  const mb = (n: number) => Math.round((n / 1024 / 1024) * 10) / 10;
  return {
    heapUsedMb: mb(m.heapUsed),
    rssMb: mb(m.rss),
    externalMb: mb(m.external),
    handles: process.getActiveResourcesInfo().length,
  };
}

/** The garbage collector (exposed on demand: `--expose-gc` is not needed). */
function collector(): () => void {
  const exposed = (globalThis as { gc?: () => void }).gc;
  if (exposed) return exposed;
  setFlagsFromString('--expose-gc');
  return runInNewContext('gc') as () => void;
}

/** Collects garbage, so heap numbers mean what is retained. */
async function settle(): Promise<void> {
  const gc = collector();
  for (let i = 0; i < 3; i++) {
    gc();
    await sleep(50);
  }
}

/** The JSON-RPC answer of an MCP POST, from a JSON body or the first `data:` event of a stream. */
async function rpcResult(response: Response): Promise<{ result?: any; error?: { message: string } }> {
  const type = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (type.includes('text/event-stream')) {
    const data = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => JSON.parse(line.slice(5)) as { id?: unknown; result?: unknown; error?: unknown })
      .find((message) => message.id !== undefined);
    return (data ?? {}) as { result?: any; error?: { message: string } };
  }
  return text ? JSON.parse(text) : {};
}

function append<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

class Recorder {
  readonly latency = new Map<string, number[]>();
  readonly failures = new Map<string, number>();
  readonly toolErrors = new Map<string, number>();
  readonly queries = new Map<string, number[]>();
  requests = 0;
  chats = 0;
  on = false;
  /** Called when a request has been answered (query counting marks its end here). */
  onAnswered?: (kind: string) => void;

  time(kind: string, ms: number): void {
    this.onAnswered?.(kind);
    if (!this.on) return;
    this.requests += 1;
    append(this.latency, kind, ms);
  }

  fail(kind: string, why: string): void {
    if (!this.on) return;
    const key = `${kind}: ${why}`;
    this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
  }

  toolError(text: string): void {
    if (!this.on) return;
    const key = text.split('\n')[0]!.slice(0, 120);
    this.toolErrors.set(key, (this.toolErrors.get(key) ?? 0) + 1);
  }
}

/** One chat of an AI app: initialize, list tools, call a few, as Claude and ChatGPT do. */
async function chat(mcpUrl: string, user: LoadUser, recorder: Recorder, abort: boolean): Promise<void> {
  let id = 0;
  const post = async (kind: string, body: Record<string, unknown>, signal?: AbortSignal) => {
    const started = performance.now();
    const isRequest = body.method !== 'notifications/initialized';
    let response: Response;
    try {
      response = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${user.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL,
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...(isRequest ? { id: ++id } : {}), ...body }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (!signal?.aborted) recorder.fail(kind, `network ${(error as Error).message}`);
      return undefined;
    }
    if (!response.ok) {
      recorder.fail(kind, `HTTP ${response.status}`);
      await response.body?.cancel();
      return undefined;
    }
    let answer: Awaited<ReturnType<typeof rpcResult>> = {};
    try {
      if (isRequest) answer = await rpcResult(response);
      else await response.body?.cancel();
    } catch (error) {
      // The app gave up while the answer was streaming in.
      if (!signal?.aborted) recorder.fail(kind, `body ${(error as Error).message}`);
      return undefined;
    }
    recorder.time(kind, performance.now() - started);
    if (answer.error) recorder.fail(kind, `rpc ${answer.error.message.slice(0, 80)}`);
    return answer.result;
  };

  await post('initialize', {
    method: 'initialize',
    params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'load', version: '1' } },
  });
  await post('notifications/initialized', { method: 'notifications/initialized' });
  const listed = (await post('tools/list', { method: 'tools/list', params: {} })) as
    | { tools: { name: string }[] }
    | undefined;
  if (!listed) return;
  const names = new Set(listed.tools.map((t) => t.name));
  const call = async (kind: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const direct = names.has(name);
    const result = (await post(
      kind,
      {
        method: 'tools/call',
        params: direct
          ? { name, arguments: args }
          : { name: 'manyplug_call_tool', arguments: { tool: name, arguments: args } },
      },
      signal,
    )) as { isError?: boolean; content?: { text?: string }[] } | undefined;
    if (result?.isError) recorder.toolError(result.content?.[0]?.text ?? 'error');
  };
  const one = user.accountNames[0]!;
  await call('tools/call one account', 'todoist_find_tasks', { account: one, query: 'today' });
  await call('tools/call every account', 'todoist_find_tasks', { query: 'overdue' });
  if (abort) {
    // The app gives up while the service is still answering: the hub must drop the call cleanly.
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await call('tools/call aborted', 'todoist_list_projects', { account: one }, controller.signal);
    return;
  }
  await call('tools/call one account', 'todoist_list_projects', { account: one });
}

/** Starts a hub, seeds it and runs the load; returns the measurements. */
export async function runMcpLoad(input: Partial<LoadOptions> = {}): Promise<LoadReport> {
  const options = { ...LOAD_DEFAULTS, ...input };
  const log = options.log ?? (() => {});
  const internet = new FakeInternet();
  fakeTodoist(internet, options.upstreamMs);
  const start = memorySample();
  const hub = await startTestHub({
    internet,
    seed: false,
    env: { DATABASE_POOL_MAX: String(options.poolMax) },
    ...(options.databaseUrl ? { databaseUrl: options.databaseUrl } : {}),
  });
  try {
    const seedStarted = Date.now();
    log(`Seeding ${options.users} users with ${options.accountsPerUser} accounts each…`);
    const users = await seedUsers(hub, options);
    const seedMs = Date.now() - seedStarted;
    log(`Seeded in ${Math.round(seedMs / 1000)} s.`);

    const recorder = new Recorder();
    const pool = hub.services.database.pool;
    const poolStats = { peakInUse: 0, peakWaiting: 0, samples: 0, waited: 0 };
    const sampler = setInterval(() => {
      if (!recorder.on) return;
      const inUse = pool.totalCount - pool.idleCount;
      poolStats.peakInUse = Math.max(poolStats.peakInUse, inUse);
      poolStats.peakWaiting = Math.max(poolStats.peakWaiting, pool.waitingCount);
      poolStats.samples += 1;
      if (pool.waitingCount > 0) poolStats.waited += 1;
    }, 25);
    let running = true;
    const worker = async (n: number) => {
      let turn = 0;
      while (running) {
        const user = users[(n * 7919 + turn * 104_729) % users.length]!;
        turn += 1;
        await chat(hub.mcpUrl, user, recorder, Math.random() < options.abortShare);
        if (recorder.on) recorder.chats += 1;
      }
    };
    const warmupMs = Math.max(1000, options.durationMs / 5);
    log(
      `Warm-up ${Math.round(warmupMs / 1000)} s, then ${Math.round(options.durationMs / 1000)} s with ${options.concurrency} apps at once…`,
    );
    const workers = Array.from({ length: options.concurrency }, (_, n) => worker(n));
    await sleep(warmupMs);
    await settle();
    const afterWarmup = memorySample();
    recorder.on = true;
    const measured = performance.now();
    await sleep(options.durationMs);
    recorder.on = false;
    const elapsed = (performance.now() - measured) / 1000;
    running = false;
    await Promise.all(workers);
    clearInterval(sampler);
    const end = memorySample();

    // Statements per request kind, measured one request at a time once the load is over.
    const queriesPerRequest = await countQueries(hub, users[0]!);

    await sleep(500);
    await settle();
    const settled = memorySample();

    const latency: Record<string, Latency> = {};
    for (const [kind, values] of [...recorder.latency].sort()) latency[kind] = summarize(values);
    const { log: _log, databaseUrl: _url, ...shown } = options;
    return {
      options: shown,
      seedMs,
      chats: recorder.chats,
      requestsPerSecond: Math.round(recorder.requests / elapsed),
      latency,
      failures: Object.fromEntries(recorder.failures),
      toolErrors: Object.fromEntries(recorder.toolErrors),
      pool: {
        max: options.poolMax,
        peakInUse: poolStats.peakInUse,
        peakWaiting: poolStats.peakWaiting,
        waitedShare: poolStats.samples ? Math.round((poolStats.waited / poolStats.samples) * 100) / 100 : 0,
      },
      queriesPerRequest,
      memory: { start, afterWarmup, end, settled },
      heapGrowthPerThousandChatsMb:
        recorder.chats > 0
          ? Math.round(((settled.heapUsedMb - afterWarmup.heapUsedMb) / recorder.chats) * 1000 * 100) / 100
          : 0,
    };
  } finally {
    await hub.close();
  }
}

/**
 * Statements each kind of MCP request sends, one chat at a time once the load is over (median of
 * three chats). Writes a request finishes after its response count towards the next one.
 */
async function countQueries(hub: TestHub, user: LoadUser): Promise<Record<string, number>> {
  const recorder = new Recorder();
  const counts = new Map<string, number[]>();
  let n = 0;
  recorder.onAnswered = (kind) => {
    append(counts, kind, n);
    n = 0;
  };
  const stop = hub.services.database.onQuery(() => {
    n += 1;
  });
  try {
    for (let run = 0; run < 3; run++) {
      n = 0;
      await chat(hub.mcpUrl, user, recorder, false);
      await sleep(100);
    }
  } finally {
    stop();
  }
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
  return Object.fromEntries([...counts].sort().map(([kind, values]) => [kind, median(values)]));
}
