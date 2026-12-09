import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpClient } from '../src/connectors/http/client.js';
import { ConnectorError } from '../src/connectors/sdk.js';
import { createNetworkPolicy, MAX_RESPONSE_BYTES, type NetworkPolicy } from '../src/lib/network.js';

/**
 * The hub is not a free download proxy: whatever a connector (or a user's own HTTP API account)
 * fetches, it reads at most `maxResponseBytes` of one answer, declared or streamed.
 */
describe('response size limit of the network policy', () => {
  let server: Server;
  let base: string;
  let policy: NetworkPolicy;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/stream') {
        // No content-length: the size only shows while reading.
        res.writeHead(200, { 'content-type': 'text/plain' });
        let sent = 0;
        const more = () => {
          while (sent < 3000) {
            sent += 500;
            if (!res.write('x'.repeat(500))) return void res.once('drain', more);
          }
          res.end();
        };
        more();
      } else if (req.url === '/declared') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '5000' });
        res.end('y'.repeat(5000));
      } else if (req.url === '/empty') {
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    policy = createNetworkPolicy({ allowPrivateNetwork: true, maxResponseBytes: 1000 });
  });

  afterAll(async () => {
    await policy.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('lets ordinary answers through untouched', async () => {
    const response = await policy.fetch(`${base}/small`);
    expect(response.status).toBe(200);
    expect(response.url).toBe(`${base}/small`);
    expect(await response.json()).toEqual({ ok: true });
    expect((await policy.fetch(`${base}/empty`)).status).toBe(204);
  });

  it('refuses a body that declares more than the limit', async () => {
    const error = await policy.fetch(`${base}/declared`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ kind: 'invalid_input', message: expect.stringMatching(/ask for less/) });
  });

  it('stops reading a streamed body once it passes the limit', async () => {
    const response = await policy.fetch(`${base}/stream`);
    const error = await response.text().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    // Connectors built on the shared HTTP client get the same user-safe error.
    const client = new HttpClient({ fetch: policy.fetch, signal: new AbortController().signal });
    await expect(client.get(`${base}/stream`)).rejects.toMatchObject({ kind: 'invalid_input' });
  });

  it('allows real-world sizes by default', () => {
    // A 25 MB Gmail attachment is about 34 MB of base64 JSON.
    expect(MAX_RESPONSE_BYTES).toBeGreaterThan(40 * 1_048_576);
  });
});
