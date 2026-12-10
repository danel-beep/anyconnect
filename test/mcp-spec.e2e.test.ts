import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BRAND } from '../src/brand.js';
import demo from '../src/connectors/builtin/demo.js';
import { ConnectorRegistry } from '../src/connectors/registry.js';
import { defineConnector } from '../src/connectors/sdk.js';
import { resetDatabase, startTestHub, type TestHub } from './helpers.js';

/**
 * The hub's MCP endpoint against the MCP specification (2026-07-28 plus the 2025 stateless
 * fallback), on the wire: version negotiation, sessions, error codes, cache hints, progress and
 * cancellation. See docs/ARCHITECTURE.md, "Соответствие спецификации".
 */

const V2025 = '2025-11-25';
const V2026 = '2026-07-28';

const events: string[] = [];
const slow = defineConnector({
  id: 'slow',
  name: 'Slow',
  description: 'Answers after a while',
  version: '1.0.0',
  credentials: z.object({ apiKey: z.string() }),
  actions: (action) => [
    action({
      name: 'wait',
      description: 'Waits ms milliseconds',
      input: z.object({ ms: z.number().int().max(10_000) }),
      hints: { readOnly: true, openWorld: false },
      run: (input, ctx) =>
        new Promise((resolve) => {
          events.push('start');
          const timer = setTimeout(() => {
            events.push('done');
            resolve({ waited: input.ms });
          }, input.ms);
          ctx.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            events.push('aborted');
          });
        }),
    }),
  ],
});

type Message = { id?: number; method?: string; result?: Record<string, unknown>; error?: { code: number } };

describe('MCP specification on the wire', () => {
  let hub: TestHub;
  let token: string;

  const post = (body: unknown, headers: Record<string, string>, signal?: AbortSignal) =>
    fetch(hub.mcpUrl, {
      method: 'POST',
      ...(signal ? { signal } : {}),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  /** Every JSON-RPC message of a response, JSON or SSE. */
  const messages = async (res: Response): Promise<Message[]> => {
    const text = await res.text();
    if (!res.headers.get('content-type')?.includes('text/event-stream')) return [JSON.parse(text)];
    return text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));
  };
  const last = async (res: Response) => (await messages(res)).at(-1)!;

  const legacy = (method: string, params: Record<string, unknown> = {}, extra: Record<string, string> = {}) =>
    post({ jsonrpc: '2.0', id: 1, method, params }, { 'mcp-protocol-version': V2025, ...extra });
  const meta2026 = {
    'io.modelcontextprotocol/protocolVersion': V2026,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'spec-test', version: '1.0.0' },
  };
  const modern = (method: string, params: Record<string, unknown> = {}, name?: string) =>
    post(
      {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: { ...params, _meta: { ...meta2026, ...(params._meta ?? {}) } },
      },
      { 'mcp-protocol-version': V2026, 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) },
    );

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({
      connectors: new ConnectorRegistry().register(demo).register(slow),
      env: { MCP_PROGRESS_SECONDS: '1' },
    });
    const workspace = (await hub.services.db.query.workspaces.findFirst())!;
    const user = (await hub.services.db.query.users.findFirst())!;
    ({ token } = await hub.services.apiTokens.create({
      workspaceId: workspace.id,
      userId: user.id,
      name: 'spec',
    }));
    await hub.services.accounts.create(workspace.id, {
      connectorId: 'slow',
      label: 'main',
      credentials: { apiKey: 'key' },
    });
  });

  afterAll(async () => {
    await hub?.close();
  });

  describe('2025 clients (initialize, stateless)', () => {
    it('negotiates the version: echoes a supported one, offers its latest for an unknown one', async () => {
      const init = (protocolVersion: string) =>
        legacy('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 't', version: '1' } });
      const known = await init('2025-06-18');
      expect(known.headers.get('mcp-session-id')).toBeNull();
      expect((await last(known)).result).toMatchObject({ protocolVersion: '2025-06-18' });
      expect((await last(await init('2099-01-01'))).result).toMatchObject({ protocolVersion: V2025 });
    });

    it('keeps no sessions: a stale session id still works, GET and DELETE are 405', async () => {
      const res = await legacy('tools/list', {}, { 'mcp-session-id': 'from-before-a-deploy' });
      expect(res.status).toBe(200);
      expect((await last(res)).result?.tools).toBeDefined();
      for (const method of ['GET', 'DELETE']) {
        const other = await fetch(hub.mcpUrl, {
          method,
          headers: { authorization: `Bearer ${token}`, 'mcp-protocol-version': V2025 },
        });
        expect(other.status).toBe(405);
        expect(other.headers.get('allow')).toBe('POST');
      }
    });

    it('answers with the JSON-RPC error codes the spec names', async () => {
      expect((await last(await legacy('tools/call', { name: 'nope', arguments: {} }))).error?.code).toBe(
        -32602,
      );
      expect((await last(await legacy('no/such_method'))).error?.code).toBe(-32601);
      const parse = await post('{not json', { 'mcp-protocol-version': V2025 });
      expect(parse.status).toBe(400);
      expect((await last(parse)).error?.code).toBe(-32700);
      // Bad arguments are a tool error the model can read and fix, not a protocol error.
      const bad = (await last(await legacy('tools/call', { name: 'slow_wait', arguments: { ms: 'x' } })))
        .result;
      expect(bad?.isError).toBe(true);
    });
  });

  describe('2026-07-28 clients (stateless, version in _meta)', () => {
    it('serves server/discover and marks tools/list as private, never cached', async () => {
      const discover = (await last(await modern('server/discover'))).result!;
      expect(discover.supportedVersions).toContain(V2026);
      expect(discover).toMatchObject({ ttlMs: 0, cacheScope: 'private' });

      const list = (await last(await modern('tools/list'))).result!;
      expect(list).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private' });
      expect(list.nextCursor).toBeUndefined();
      for (const tool of list.tools as Array<{ annotations: Record<string, unknown> }>) {
        expect(Object.keys(tool.annotations).sort()).toEqual(
          ['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint', 'title'].sort(),
        );
      }
    });

    it('rejects an unsupported version (-32022) and headers that disagree with the body (-32020)', async () => {
      const unsupported = await post(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: { ...meta2026, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } },
        },
        { 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'tools/list' },
      );
      expect(unsupported.status).toBe(400);
      expect((await last(unsupported)).error?.code).toBe(-32022);

      const mismatch = await post(
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta2026 } },
        { 'mcp-protocol-version': V2026, 'mcp-method': 'tools/call' },
      );
      expect((await last(mismatch)).error?.code).toBe(-32020);
    });

    it('answers a call with resultType and the server identity in _meta', async () => {
      const result = (
        await last(await modern('tools/call', { name: 'slow_wait', arguments: { ms: 1 } }, 'slow_wait'))
      ).result!;
      expect(result.resultType).toBe('complete');
      expect(result.isError).toBeFalsy();
      expect(result._meta).toMatchObject({ 'io.modelcontextprotocol/serverInfo': { name: BRAND.slug } });
    });
  });

  describe('long calls', () => {
    const progressOf = (all: Message[]) =>
      all
        .filter((m) => m.method === 'notifications/progress')
        .map((m) => (m as unknown as { params: { progressToken: unknown; progress: number } }).params);

    it('reports growing progress to a client that sent a progressToken, and stops when done', async () => {
      for (const send of [
        () =>
          legacy('tools/call', {
            name: 'slow_wait',
            arguments: { ms: 2600 },
            _meta: { progressToken: 'p-2025' },
          }),
        () =>
          modern(
            'tools/call',
            { name: 'slow_wait', arguments: { ms: 2600 }, _meta: { progressToken: 'p-2026' } },
            'slow_wait',
          ),
      ]) {
        const res = await send();
        expect(res.headers.get('content-type')).toContain('text/event-stream');
        const all = await messages(res);
        const progress = progressOf(all);
        expect(progress.length).toBeGreaterThanOrEqual(2);
        expect(progress.map((p) => p.progress)).toEqual(progress.map((_, i) => i + 1));
        expect(all.at(-1)?.result?.structuredContent ?? all.at(-1)?.result?.content).toBeDefined();
        expect(all.at(-1)?.method).toBeUndefined();
      }
    });

    it('sends no progress without a token', async () => {
      const all = await messages(await legacy('tools/call', { name: 'slow_wait', arguments: { ms: 1300 } }));
      expect(progressOf(all)).toEqual([]);
    });

    it('cancels the service call when the client closes the stream', async () => {
      for (const send of [
        (signal: AbortSignal) =>
          post(
            {
              jsonrpc: '2.0',
              id: 7,
              method: 'tools/call',
              params: { name: 'slow_wait', arguments: { ms: 5000 } },
            },
            { 'mcp-protocol-version': V2025 },
            signal,
          ),
        (signal: AbortSignal) =>
          post(
            {
              jsonrpc: '2.0',
              id: 7,
              method: 'tools/call',
              params: { name: 'slow_wait', arguments: { ms: 5000 }, _meta: meta2026 },
            },
            { 'mcp-protocol-version': V2026, 'mcp-method': 'tools/call', 'mcp-name': 'slow_wait' },
            signal,
          ),
      ]) {
        events.length = 0;
        const controller = new AbortController();
        const pending = send(controller.signal).catch(() => undefined);
        await expect.poll(() => events).toContain('start');
        controller.abort();
        await pending;
        await expect.poll(() => events).toContain('aborted');
        expect(events).not.toContain('done');
      }
    });
  });
});
