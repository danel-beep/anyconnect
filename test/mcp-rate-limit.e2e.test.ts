import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser } from '../src/core/identity.js';
import { resetDatabase, startTestHub, type TestHub } from './helpers.js';

/**
 * One person's AI apps share a request allowance on the MCP endpoints (`MCP_RATE_LIMIT` per
 * minute), so a runaway agent loop slows only its owner, never everyone else on the hub.
 */
describe('MCP requests per person', () => {
  let hub: TestHub;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({ seed: false, env: { MCP_RATE_LIMIT: '5' } });
    for (const name of ['ann', 'bob']) {
      const { user, workspace } = await createUser(hub.services.db, { email: `${name}@example.com` });
      for (const app of ['claude', 'chatgpt']) {
        ({ token: tokens[`${name}:${app}`] } = await hub.services.apiTokens.create({
          workspaceId: workspace.id,
          userId: user.id,
          name: app,
          scopes: ['mcp'],
        }));
      }
    }
  });

  afterAll(async () => {
    await hub?.close();
  });

  const list = (token: string) =>
    fetch(hub.mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

  it('slows down one person past the limit, across all their apps, and nobody else', async () => {
    for (let i = 0; i < 3; i++) expect((await list(tokens['ann:claude']!)).status).toBe(200);
    for (let i = 0; i < 2; i++) expect((await list(tokens['ann:chatgpt']!)).status).toBe(200);

    const limited = await list(tokens['ann:chatgpt']!);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 } });
    expect((await list(tokens['ann:claude']!)).status).toBe(429);

    expect((await list(tokens['bob:claude']!)).status).toBe(200);
  });
});
