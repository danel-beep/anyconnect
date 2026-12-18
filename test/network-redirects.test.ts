import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConnectorError } from '../src/connectors/sdk.js';
import { boundFetch, createNetworkPolicy, type NetworkPolicy } from '../src/lib/network.js';

/**
 * Redirects, deadlines and URL notations of the hub's network policy (`ctx.fetch`). Size limits
 * live in network-limits.test.ts; the public-address table in oauth-units.test.ts.
 */
describe('network policy: redirects and deadlines', () => {
  const seen: {
    server: 'a' | 'b';
    method?: string;
    url?: string;
    headers: IncomingHttpHeaders;
    body: string;
  }[] = [];
  let a: Server;
  let b: Server;
  let baseA: string;
  let baseB: string;
  let policy: NetworkPolicy;

  const listen = async (server: Server) => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    const handler = (name: 'a' | 'b') =>
      createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          seen.push({ server: name, method: req.method, url: req.url, headers: req.headers, body });
          const path = req.url ?? '/';
          const go = (status: number, location: string) => {
            res.writeHead(status, { location });
            res.end();
          };
          if (path === '/to-b') return go(302, `${baseB}/landing`);
          if (path === '/same') return go(301, '/landing');
          if (path === '/post-302') return go(302, '/landing');
          if (path === '/post-307') return go(307, '/landing');
          if (path === '/see-other') return go(303, '/landing');
          if (path === '/loop') return go(302, '/loop');
          if (path === '/to-file') return go(302, 'file:///etc/passwd');
          if (path === '/with-login') return go(302, 'http://user:secret@127.0.0.1/');
          if (path === '/drip') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            const timer = setInterval(() => res.write('.'), 50);
            res.on('close', () => clearInterval(timer));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ server: name, path }));
        });
      });
    a = handler('a');
    b = handler('b');
    baseA = await listen(a);
    baseB = await listen(b);
    policy = createNetworkPolicy({ allowPrivateNetwork: true, maxDurationMs: 1_000 });
  });

  afterAll(async () => {
    await policy.close();
    for (const server of [a, b]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  const last = () => seen[seen.length - 1]!;
  const secrets = {
    authorization: 'Bearer secret-token',
    'x-api-key': 'secret-key',
    'private-token': 'secret-private',
    cookie: 'session=secret',
    accept: 'application/json',
    'user-agent': 'Manyplug-test',
  };

  it('drops credential headers on a redirect to another origin', async () => {
    const response = await policy.fetch(`${baseA}/to-b`, { headers: secrets });
    expect(await response.json()).toEqual({ server: 'b', path: '/landing' });
    expect(response.redirected).toBe(true);
    expect(response.url).toBe(`${baseB}/landing`);
    const headers = last().headers;
    expect(last().server).toBe('b');
    for (const name of ['authorization', 'x-api-key', 'private-token', 'cookie']) {
      expect(headers[name]).toBeUndefined();
    }
    expect(headers.accept).toBe('application/json');
    expect(headers['user-agent']).toBe('Manyplug-test');
  });

  it('keeps headers on a redirect within the same origin', async () => {
    const response = await policy.fetch(`${baseA}/same`, { headers: secrets });
    expect(await response.json()).toEqual({ server: 'a', path: '/landing' });
    expect(last().headers['x-api-key']).toBe('secret-key');
    expect(last().headers.authorization).toBe('Bearer secret-token');
  });

  it('turns a POST into a GET on 302 and 303, and repeats it with its body on 307', async () => {
    const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"n":1}' };
    await (await policy.fetch(`${baseA}/post-302`, post)).json();
    expect(last()).toMatchObject({ method: 'GET', body: '' });
    expect(last().headers['content-type']).toBeUndefined();
    await (await policy.fetch(`${baseA}/see-other`, { ...post, method: 'PUT' })).json();
    expect(last()).toMatchObject({ method: 'GET', body: '' });
    await (await policy.fetch(`${baseA}/post-307`, post)).json();
    expect(last()).toMatchObject({ method: 'POST', body: '{"n":1}', url: '/landing' });
  });

  it('stops an endless redirect chain', async () => {
    const error = await policy.fetch(`${baseA}/loop`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect((error as Error).message).toMatch(/redirected more than 20 times/);
  });

  it.each([
    ['/to-file', /Unsupported URL scheme file:/],
    ['/with-login', /embedded credentials/],
  ])('refuses a redirect %s', async (path, message) => {
    const error = await policy.fetch(`${baseA}${path}`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect((error as Error).message).toMatch(message);
  });

  it('hands a redirect back as is when the caller follows it itself', async () => {
    const response = await policy.fetch(`${baseA}/to-b`, { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`${baseB}/landing`);
  });

  it('ends a request that drips bytes past the deadline, even without a signal', async () => {
    const started = Date.now();
    const error = await policy
      .fetch(`${baseA}/drip`)
      .then((r) => r.text())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('ends a request when the call it belongs to ends', async () => {
    const generous = createNetworkPolicy({ allowPrivateNetwork: true });
    try {
      const call = new AbortController();
      const fetch = boundFetch(generous.fetch, call.signal);
      const reading = fetch(`${baseA}/drip`).then((r) => r.text());
      setTimeout(() => call.abort(new Error('call over')), 200);
      await expect(reading).rejects.toThrow();
      // The caller's own signal still works alongside.
      const own = new AbortController();
      own.abort(new Error('own'));
      await expect(fetch(`${baseA}/`, { signal: own.signal })).rejects.toThrow();
    } finally {
      await generous.close();
    }
  });
});

describe('network policy: private addresses in any notation', () => {
  const strict = createNetworkPolicy({ allowPrivateNetwork: false });
  afterAll(() => strict.close());

  it.each([
    'http://127.1/',
    'http://0x7f000001/',
    'http://017700000001/',
    'http://2130706433/',
    'http://0177.0.0.1/',
    'http://0/',
    'http://①②⑦.0.0.1/',
    'http://127。0。0。1/',
    'http://%31%32%37.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[0:0:0:0:0:ffff:a9fe:a9fe]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://[2002:a9fe:a9fe::]/',
    'http://[fd00:ec2::254]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/',
    'http://localhost/',
    'http://LOCALHOST/',
    'http://ⓛocalhost/',
  ])('refuses %s', async (url) => {
    const error = (await strict.fetch(url).catch((e: unknown) => e)) as Error & { cause?: Error };
    expect(error).toBeInstanceOf(Error);
    expect(String(error.cause?.message ?? error.message)).toMatch(/private address|non-public address/);
  });
});
