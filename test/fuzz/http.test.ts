import * as fc from 'fast-check';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import demo from '../../src/connectors/builtin/demo.js';
import { ConnectorRegistry } from '../../src/connectors/registry.js';
import type { ErrorEvent } from '../../src/ops/errors.js';
import { resetDatabase, startTestHub, type TestHub } from '../helpers.js';
import { check, deeplyNested, expectPrototypeClean, hostileJson } from './fuzz.js';

/**
 * The hub's public HTTP surface with hostile input: OAuth (client registration, token, revoke,
 * authorize) and MCP (any JSON-RPC body, any arguments to every tool). Whatever arrives, the answer
 * is a clean 4xx or a tool error — never a 500, never an error in error tracking, and the hub keeps
 * answering.
 */

let hub: TestHub;
let token: string;
let tools: string[] = [];
const captured: ErrorEvent[] = [];
let n = 0;

/** A fresh client address per request, so rate limits (per IP) do not hide the code behind them. */
const nextIp = () => {
  n++;
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
};
const latin1 = (s: string) => s.replace(/[^\x20-\x7e]/g, '');

const OAUTH_KEYS = [
  'grant_type',
  'code',
  'redirect_uri',
  'client_id',
  'client_secret',
  'code_verifier',
  'code_challenge',
  'code_challenge_method',
  'refresh_token',
  'resource',
  'scope',
  'state',
  'response_type',
  'token',
  'token_type_hint',
] as const;
const oauthValue = fc.oneof(
  fc.string(),
  fc.constantFrom(
    'authorization_code',
    'refresh_token',
    'client_credentials',
    'S256',
    'plain',
    'code',
    'mcp offline_access',
    'https://evil.example/cb',
    'http://127.0.0.1:1/cb',
    'javascript:alert(1)',
    'mcp_cli_x',
  ),
);
const oauthParams = fc.dictionary(fc.constantFrom(...OAUTH_KEYS), oauthValue, { maxKeys: 8 });

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('x-forwarded-for', nextIp());
  const res = await fetch(`${hub.baseUrl}${path}`, { ...init, headers, redirect: 'manual' });
  await res.arrayBuffer();
  return res;
}

function mcp(body: unknown, raw = false): Promise<Response> {
  return call('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
    },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

beforeAll(async () => {
  await resetDatabase();
  hub = await startTestHub({
    connectors: new ConnectorRegistry().register(demo),
    // Calls that wait for the person's confirmation answer at once; no per-person limit on /mcp
    // (the long run makes tens of thousands of calls).
    env: { TRUST_PROXY: '1', CONFIRMATION_WAIT_SECONDS: '0', MCP_RATE_LIMIT: '0' },
    // Client ids that are URLs make the hub fetch a document: keep that off the network.
    fetchDocument: (async () => {
      throw new Error('no network in fuzz tests');
    }) as never,
  });
  hub.services.ops.errors.addSink({ name: 'fuzz', capture: (event) => void captured.push(event) });
  const workspace = (await hub.services.db.query.workspaces.findFirst())!;
  const user = (await hub.services.db.query.users.findFirst())!;
  ({ token } = await hub.services.apiTokens.create({
    workspaceId: workspace.id,
    userId: user.id,
    name: 'fuzz',
  }));
  const res = await fetch(hub.mcpUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  const text = await res.text();
  const json = JSON.parse(
    text.startsWith('{')
      ? text
      : text
          .split('\n')
          .find((l) => l.startsWith('data: '))!
          .slice(6),
  );
  tools = (json.result.tools as { name: string }[]).map((t) => t.name);
  expect(tools.length).toBeGreaterThan(3);
});

afterEach(async () => {
  await hub.services.ops.errors.flush();
  expect(captured.map((e) => `${e.type}: ${e.message}`)).toEqual([]);
  expectPrototypeClean();
});

afterAll(async () => {
  await hub?.close();
});

describe('fuzz: public HTTP surface', () => {
  it('client registration takes any JSON', async () => {
    const metadata = fc.oneof(
      hostileJson,
      fc.record(
        {
          redirect_uris: fc.oneof(fc.array(oauthValue, { maxLength: 3 }), hostileJson),
          client_name: fc.oneof(fc.string(), hostileJson),
          grant_types: fc.oneof(fc.array(oauthValue, { maxLength: 3 }), hostileJson),
          response_types: hostileJson,
          token_endpoint_auth_method: fc.oneof(
            fc.constantFrom('none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt'),
            hostileJson,
          ),
          scope: oauthValue,
          logo_uri: oauthValue,
          client_uri: oauthValue,
          software_id: hostileJson,
        },
        { requiredKeys: [] },
      ),
    );
    await check(80, metadata, async (body) => {
      const res = await call('/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body) ?? 'null',
      });
      expect([201, 400, 401, 413, 429]).toContain(res.status);
    });
  });

  it('token and revoke endpoints take any form and any Authorization header', async () => {
    await check(120, oauthParams, fc.option(fc.string(), { nil: undefined }), async (params, auth) => {
      for (const path of ['/oauth/token', '/oauth/revoke']) {
        const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
        if (auth !== undefined) headers.authorization = latin1(auth.startsWith('B') ? auth : `Basic ${auth}`);
        const res = await call(path, {
          method: 'POST',
          headers,
          body: new URLSearchParams(params).toString(),
        });
        expect(res.status, path).toBeLessThan(500);
      }
    });
  });

  it('regression: a resource of many slashes is checked at once (the slash trim backtracked)', () => {
    // Reached from /oauth/authorize with any registered client (registration is open).
    const resource = `https://h.example/${'/'.repeat(200_000)}x`;
    const start = performance.now();
    expect(hub.services.oauth.canonicalResource(resource)).toBeUndefined();
    expect(hub.services.oauth.canonicalResource(`${hub.mcpUrl}///`)).toBe(hub.mcpUrl);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('the authorization page takes any query', async () => {
    await check(120, oauthParams, async (params) => {
      const res = await call(`/oauth/authorize?${new URLSearchParams(params)}`);
      expect(res.status).toBeLessThan(500);
    });
  });

  it('MCP: any JSON-RPC body gets an answer, not a crash', async () => {
    const body = fc.oneof(
      fc.string(),
      hostileJson.map((v) => JSON.stringify(v) ?? 'null'),
      fc
        .record(
          {
            jsonrpc: fc.oneof(fc.constant('2.0'), hostileJson),
            id: hostileJson,
            method: fc.oneof(
              fc.constantFrom(
                'tools/list',
                'tools/call',
                'initialize',
                'ping',
                'resources/list',
                'prompts/get',
                'notifications/cancelled',
              ),
              fc.string(),
            ),
            params: hostileJson,
          },
          { requiredKeys: [] },
        )
        .map((m) => JSON.stringify(m)),
    );
    await check(150, body, async (raw) => {
      const res = await mcp(raw, true);
      expect(res.status).toBeLessThan(500);
    });
  });

  it('MCP: any arguments to any tool give a result or a tool error', async () => {
    const args = fc.oneof(
      hostileJson,
      fc.dictionary(
        fc.oneof(
          fc.constantFrom(
            'account',
            'fields',
            'cursor',
            'limit',
            'query',
            'id',
            'text',
            'to',
            'tool',
            'arguments',
            'calls',
            'confirm',
          ),
          fc.string({ maxLength: 6 }),
        ),
        hostileJson,
        { maxKeys: 5 },
      ),
    );
    await check(300, fc.constantFrom(...tools), args, async (name, input) => {
      const res = await mcp({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name, arguments: input },
      });
      expect(res.status).toBeLessThan(500);
    });
  });

  it('regression: deeply nested arguments and huge strings are answered', async () => {
    for (const name of tools) {
      const deep = await mcp({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { query: deeplyNested(5_000) } },
      });
      expect(deep.status, name).toBeLessThan(500);
    }
    const res = await mcp(
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":${'['.repeat(100_000)}${']'.repeat(100_000)}}`,
      true,
    );
    expect(res.status).toBeLessThan(500);
    const ok = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(ok.status).toBe(200);
  });
});
