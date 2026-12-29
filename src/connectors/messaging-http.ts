/**
 * HTTP helpers for direct messenger transports (Bot API, Cloud API). Part of the connector SDK.
 *
 * The important rule: a request that may have reached the messenger must never be retried
 * blindly, or the message is sent twice. Only failures that happen before the request leaves
 * (DNS, refused connection) are safe to retry; anything else is rethrown as is and the
 * dispatcher records the job as `uncertain` unless the transport can deduplicate.
 */
import { DeliveryError } from './messaging.js';
import { ConnectorError, type FetchLike } from './sdk.js';

const NOT_SENT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Runs a request that may send a message: failures that never left this machine become a
 * retryable {@link DeliveryError}, anything else is rethrown as is.
 */
export async function deliveryAttempt<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    const code = errorCode(error);
    if (code && NOT_SENT_CODES.has(code)) {
      throw new DeliveryError('transient', `Network error (${code})`, { cause: error });
    }
    throw error;
  }
}

/** `fetch` that turns "never left this machine" failures into a retryable {@link DeliveryError}. */
export function deliveryFetch(fetch: FetchLike, url: string | URL, init: RequestInit): Promise<Response> {
  return deliveryAttempt(() => fetch(url, init));
}

/** Reads a JSON body, tolerating empty or non-JSON error pages. */
export async function readJson(response: Response): Promise<any> {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 300) };
  }
}

/** Constant-time string comparison for webhook secrets. */
export function secretsEqual(a: string | undefined, b: string): boolean {
  if (a === undefined || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Downloads a file a message should carry, for messengers that cannot fetch a link themselves.
 * Goes through the connector's `fetch` (the hub's network policy: no private addresses) and stops
 * reading past `maxBytes`, so a huge or endless response cannot exhaust memory. Failures are
 * {@link DeliveryError}s: nothing was sent yet, so a server error is safe to retry.
 */
export async function downloadForUpload(
  fetch: FetchLike,
  url: string,
  options: { maxBytes: number; signal?: AbortSignal },
): Promise<{ data: Uint8Array; mimeType: string; name: string }> {
  let response: Response;
  try {
    response = await fetch(url, { ...(options.signal ? { signal: options.signal } : {}) });
  } catch (error) {
    // A link the hub's network policy refuses (a private address) never works: say so, no retries.
    if (refusedByPolicy(error)) {
      throw new DeliveryError(
        'rejected',
        'The file link points to a private network address; use a public https link',
        { cause: error },
      );
    }
    throw new DeliveryError('transient', 'Could not download the file to send', { cause: error });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new DeliveryError(
      response.status >= 500 ? 'transient' : 'rejected',
      `Could not download the file to send (HTTP ${response.status})`,
    );
  }
  const tooLarge = () =>
    new DeliveryError('rejected', `The file is larger than ${Math.round(options.maxBytes / 1_048_576)} MB`);
  if (Number(response.headers.get('content-length') ?? 0) > options.maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > options.maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    data,
    mimeType: response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream',
    name: fileNameFromUrl(url),
  };
}

/**
 * Whether a failed request was stopped by the hub's network policy: a `permission` ConnectorError
 * (an IP-literal host) or the policy's DNS check (`UnsafeUrlError`, matched by name because the
 * SDK cannot import the hub), anywhere in the error's cause chain (fetch wraps connect errors).
 */
function refusedByPolicy(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current instanceof ConnectorError && current.kind === 'permission') return true;
    if (current.name === 'UnsafeUrlError') return true;
    current = current.cause;
  }
  return false;
}

/**
 * The last path segment of a link, decoded, as a file name. An encoded slash (`%2F`) or control
 * character must not come back as part of the name: it would read as a folder or a line break
 * wherever the name goes next.
 */
export function fileNameFromUrl(url: string): string {
  try {
    const segment = decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '');
    return segment.replace(/[/\\\p{Cc}]/gu, '_').replace(/^\.{1,2}$/, '') || 'file';
  } catch {
    return 'file';
  }
}
