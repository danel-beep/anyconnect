import dns from 'node:dns';
import net from 'node:net';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';
import {
  ConnectorError,
  type FetchLike,
  type LookupFunction,
  type NetworkAccess,
} from '../connectors/sdk.js';
import { guardedLookup, isPublicAddress } from './safe-fetch.js';

/**
 * Outbound network access handed to connectors (`ctx.fetch`, `ctx.network`).
 *
 * In production every connection is checked at connect time against the public-address policy of
 * `safe-fetch.ts`, so neither a user-supplied URL, a redirect nor DNS rebinding can reach private
 * networks (cloud metadata, the database, other services). Local development and tests may allow
 * private addresses.
 */
export interface NetworkPolicy extends NetworkAccess {
  fetch: FetchLike;
  close(): Promise<void>;
}

/**
 * The most a connector may read from one response (64 MB). Above any real answer (a 25 MB Gmail
 * attachment is about 34 MB as base64 JSON; hub files hold 20 MB), so it only stops a huge or
 * endless body from filling the hub's memory or turning it into a free download proxy.
 */
export const MAX_RESPONSE_BYTES = 64 * 1_048_576;

/**
 * The longest one outbound request may take, redirects and the whole body included (10 minutes).
 * Callers pass their own shorter deadline (a tool call has two minutes); this only stops a request
 * that was started without one from being held open forever by a server that drips bytes.
 */
export const MAX_REQUEST_MS = 10 * 60_000;

/** The most redirects one request follows (the fetch standard's limit). */
const MAX_REDIRECTS = 20;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Request headers that may follow a redirect to another origin. Everything else is dropped there:
 * services put credentials in headers of their own (`X-Api-Key`, `Private-Token`…), which the
 * fetch standard would forward to whatever host a redirect names (it only drops `Authorization`).
 * A download link that leads to a storage host (S3, a CDN) never needs them.
 */
const CROSS_ORIGIN_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-language',
  'content-type',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-unmodified-since',
  'pragma',
  'range',
  'user-agent',
]);

/** Only plain http(s) URLs without embedded credentials, for the first request and every redirect. */
function checkUrl(url: URL): void {
  if (url.username || url.password) {
    throw new ConnectorError('invalid_input', 'URLs with embedded credentials are not allowed');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConnectorError('invalid_input', `Unsupported URL scheme ${url.protocol}`);
  }
}

/**
 * Follows redirects the way fetch does (method and body rules of the fetch standard, 20 hops at
 * most), except that a hop to another origin carries only {@link CROSS_ORIGIN_HEADERS}. Each hop
 * connects through the policy's agent, so a redirect to a private address is refused like any
 * other request.
 */
async function followRedirects(
  first: string,
  init: RequestInit,
  send: (url: string, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  let url = first;
  let current: RequestInit = { ...init, redirect: 'manual' };
  for (let hop = 0; ; hop++) {
    const response = await send(url, current);
    const location = response.headers.get('location');
    if (!REDIRECTS.has(response.status) || location === null) {
      if (hop === 0) return response;
      // A built Response cannot say it was redirected: keep where the answer came from.
      Object.defineProperties(response, { url: { value: url }, redirected: { value: true } });
      return response;
    }
    void response.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) {
      throw new ConnectorError('upstream', `The service redirected more than ${MAX_REDIRECTS} times`, {
        fromService: true,
      });
    }
    const next = new URL(location, url);
    checkUrl(next);
    const method = (current.method ?? 'GET').toUpperCase();
    const headers = new Headers(current.headers);
    let body = current.body;
    if (
      response.status === 303
        ? method !== 'HEAD'
        : (response.status === 301 || response.status === 302) && method === 'POST'
    ) {
      current = { ...current, method: 'GET' };
      body = undefined;
      for (const name of [
        'content-type',
        'content-length',
        'content-encoding',
        'content-language',
        'content-location',
      ]) {
        headers.delete(name);
      }
    } else if (body instanceof ReadableStream) {
      // A streamed body was spent on the first hop and cannot be sent again.
      throw new ConnectorError('upstream', 'The service redirected a streamed upload', { fromService: true });
    }
    if (next.origin !== new URL(url).origin) {
      for (const name of [...headers.keys()]) {
        if (!CROSS_ORIGIN_HEADERS.has(name)) headers.delete(name);
      }
    }
    current = { ...current, headers, body: body ?? null };
    url = next.toString();
  }
}

/** Statuses whose responses never carry a body (a `Response` with one cannot be built). */
const NO_BODY = new Set([101, 103, 204, 205, 304]);

const tooLarge = (maxBytes: number) =>
  new ConnectorError(
    'invalid_input',
    `The service answered with more than ${Math.round(maxBytes / 1_048_576)} MB; ask for less (a filter, a smaller page, one file at a time).`,
  );

/** The response with its body cut off by an error past `maxBytes` (declared or counted as it streams). */
export function capResponse(response: Response, maxBytes: number): Response {
  if (!response.body || NO_BODY.has(response.status)) return response;
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
    void response.body.cancel().catch(() => {});
    throw tooLarge(maxBytes);
  }
  let seen = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) controller.error(tooLarge(maxBytes));
        else controller.enqueue(chunk);
      },
    }),
  );
  const capped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  // A built Response has no URL of its own; keep where the answer came from (after redirects).
  Object.defineProperties(capped, {
    url: { value: response.url },
    redirected: { value: response.redirected },
  });
  return capped;
}

export function createNetworkPolicy(options: {
  allowPrivateNetwork: boolean;
  /** Largest response body a connector may read (default {@link MAX_RESPONSE_BYTES}). */
  maxResponseBytes?: number;
  /** Longest a request may take, redirects and body included (default {@link MAX_REQUEST_MS}). */
  maxDurationMs?: number;
}): NetworkPolicy {
  const allowPrivate = options.allowPrivateNetwork;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const maxDurationMs = options.maxDurationMs ?? MAX_REQUEST_MS;
  const lookup: LookupFunction = allowPrivate
    ? (hostname, lookupOptions, callback) => dns.lookup(hostname, lookupOptions, callback as never)
    : (guardedLookup as unknown as LookupFunction);
  const assertHostAllowed = (host: string) => {
    const bare = host.replace(/^\[|\]$/g, '');
    if (!allowPrivate && net.isIP(bare) && !isPublicAddress(bare)) {
      throw new ConnectorError('permission', `Connections to the private address ${bare} are not allowed`);
    }
  };
  // The check runs before every connection, including redirects and IP-literal hosts (which never
  // reach `lookup`).
  const baseConnector = buildConnector({ lookup: lookup as never, timeout: 10_000 });
  const agent = new Agent({
    connect: (connectOptions, callback) => {
      try {
        assertHostAllowed(connectOptions.hostname);
      } catch (error) {
        callback(error as Error, null);
        return;
      }
      baseConnector(connectOptions, callback);
    },
    headersTimeout: 60_000,
    bodyTimeout: 120_000,
  });
  const fetch: FetchLike = async (input, init) => {
    // undici's fetch has its own Request class: pass plain url + init instead of a global Request.
    let url: string;
    let requestInit: RequestInit = init ?? {};
    if (input instanceof Request) {
      url = input.url;
      requestInit = {
        method: input.method,
        headers: input.headers,
        ...(input.body ? { body: input.body, duplex: 'half' } : {}),
        signal: input.signal,
        redirect: input.redirect,
        ...init,
      } as RequestInit;
    } else {
      url = input.toString();
    }
    checkUrl(new URL(url));
    if (requestInit.body instanceof FormData) {
      // undici's own fetch does not recognise the global FormData (it would send "[object
      // FormData]"): encode the multipart body here, with its boundary header.
      const encoded = new Response(requestInit.body);
      const headers = new Headers(requestInit.headers);
      headers.set('content-type', encoded.headers.get('content-type')!);
      requestInit = { ...requestInit, headers, body: new Uint8Array(await encoded.arrayBuffer()) };
    }
    // Every request ends by the deadline, also when the caller passed no signal of its own (a slow
    // drip of bytes never trips the idle body timeout).
    const deadline = AbortSignal.timeout(maxDurationMs);
    const signal = requestInit.signal ? AbortSignal.any([requestInit.signal, deadline]) : deadline;
    const send = (target: string, init: RequestInit) =>
      undiciFetch(target, { ...init, signal, dispatcher: agent } as never) as unknown as Promise<Response>;
    const mode = requestInit.redirect ?? 'follow';
    const response =
      mode === 'follow' ? await followRedirects(url, requestInit, send) : await send(url, requestInit);
    return capResponse(response, maxResponseBytes);
  };
  return { lookup, assertHostAllowed, fetch, close: () => agent.close() };
}

/**
 * `fetch` whose every request also ends when `signal` aborts. A connector gets this with its call's
 * signal, so a request it starts without passing `ctx.signal` still stops when the call is over.
 */
export function boundFetch(fetch: FetchLike, signal: AbortSignal): FetchLike {
  return (input, init) => {
    const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return fetch(input, { ...init, signal: own ? AbortSignal.any([own, signal]) : signal });
  };
}
