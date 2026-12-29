import { randomBytes } from 'node:crypto';
import { type ContentBlock, type ErrorKind, isRawResult } from '../connectors/sdk.js';

/**
 * A question the hub needs the user to answer before the call can continue (e.g. "Send this
 * email?"). Transports that can ask in the chat (MCP elicitation) do so and retry the call with
 * the answer in `Interaction.answers[key]` and `state` echoed back; others show `content`.
 */
export interface HubQuestion {
  key: string;
  message: string;
  /** Flat JSON Schema of the answer form (MCP elicitation restricted schema). */
  schema: { type: 'object'; properties: Record<string, Record<string, unknown>>; required?: string[] };
  /** Opaque, integrity-protected state the transport echoes back with the answer. */
  state: string;
}

/** Result in MCP CallToolResult shape (kept local so the hub core does not depend on the MCP SDK). */
export interface ToolCallResult {
  [key: string]: unknown;
  content: ContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  /** Set when the call waits for the user's answer in the chat; see {@link HubQuestion}. */
  question?: HubQuestion;
}

export type ExecErrorKind = ErrorKind | 'timeout' | 'cancelled' | 'internal' | 'hub';

/**
 * What executor stages pass around: a tool result plus internal details that never leave the hub
 * (`toTransport` strips them): the JSON value before serialization and the error classification.
 */
export interface ExecResult extends ToolCallResult {
  /** The action's value (JSON-serializable), when it returned one; `shape` works on it. */
  data?: unknown;
  /**
   * `fromService`: the message is the service's own text (an API's error body, a remote MCP
   * server's answer), so it reaches the model marked as untrusted like any other third-party text.
   */
  error?: { kind: ExecErrorKind; retryAfterSeconds?: number; fromService?: boolean };
  /** Notes added with {@link withNotice}, kept apart for results merged into another (batches). */
  notices?: string[];
}

export function errorResult(
  message: string,
  kind: ExecErrorKind = 'hub',
  retryAfterSeconds?: number,
): ExecResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
    error: { kind, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) },
  };
}

/** Compact JSON: pretty-printing costs ~25% more tokens and models read compact JSON just as well. */
export function serialize(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null');
}

/** Turns a JSON value into a result whose text and structured content agree. */
export function dataResult(data: unknown): ExecResult {
  if (data === undefined) return { content: [{ type: 'text', text: 'Done.' }] };
  const structured =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? { structuredContent: data as Record<string, unknown> }
      : {};
  return { content: [{ type: 'text', text: serialize(data) }], ...structured, data };
}

export function normalizeResult(value: unknown): ExecResult {
  if (isRawResult(value)) {
    const { content, structuredContent, isError } = value;
    const structured = structuredContent && (limitDepth(structuredContent) as Record<string, unknown>);
    return {
      content,
      ...(structured ? { structuredContent: structured } : {}),
      ...(isError ? { isError } : {}),
    };
  }
  return dataResult(limitDepth(value));
}

/**
 * How deeply a result may nest. Real service data stays far below it; hostile JSON (a remote MCP
 * server, a custom HTTP API) can nest tens of thousands of levels, which overflows the stack of
 * every recursive step after it (shaping, merging, audit) instead of failing cleanly.
 */
export const MAX_RESULT_DEPTH = 64;
const TOO_DEEP = `[nested deeper than ${MAX_RESULT_DEPTH} levels]`;

/** `value` with everything below `max` levels replaced by a short note; the same value when it fits. */
export function limitDepth(value: unknown, max = MAX_RESULT_DEPTH): unknown {
  return depthOf(value, max) > max ? cut(value, max) : value;
}

/** Nesting depth of a JSON-like value, counted without recursion and only up to `stop` + 1. */
function depthOf(value: unknown, stop: number): number {
  let deepest = 0;
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (!isContainer(node)) continue;
    if (depth + 1 > deepest) deepest = depth + 1;
    if (deepest > stop) return deepest;
    for (const child of Object.values(node)) stack.push([child, depth + 1]);
  }
  return deepest;
}

/** Arrays and plain objects: what JSON nests. Dates, buffers and class instances are left alone. */
function isContainer(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return Array.isArray(value) || proto === Object.prototype || proto === null;
}

function cut(value: unknown, levels: number): unknown {
  if (!isContainer(value)) return value;
  if (levels === 0) return TOO_DEEP;
  if (Array.isArray(value)) return value.map((item) => cut(item, levels - 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cut(v, levels - 1)]));
}

export function resultText(result: ToolCallResult): string {
  return result.content
    .filter((c) => c.type === 'text')
    .map((c) => (c as { text: string }).text)
    .join('\n');
}

/** Strips executor internals before a result leaves the hub. */
export function toTransport(result: ExecResult): ToolCallResult {
  const { data: _data, error: _error, notices: _notices, ...rest } = result;
  return rest;
}

/** Key of the hub's notes for the AI inside `structuredContent` (see {@link withNotice}). */
export const NOTICES_KEY = 'hub_notices';

/**
 * Adds a note for the AI to a result: a quota warning, a "not repeated" notice. Clients that read
 * `structuredContent` (Claude, Claude Code, ChatGPT) show the model that value and not the text
 * blocks next to it, so a note only in the text would never reach the model. It goes in both: a
 * text block (where `at` says) and the `hub_notices` list in `structuredContent`, when there is one.
 * The rule for every result that leaves the hub: `structuredContent` says all the text says.
 */
export function withNotice(result: ExecResult, text: string, at: 'start' | 'end' = 'end'): ExecResult {
  const block = { type: 'text' as const, text };
  const content = at === 'start' ? [block, ...result.content] : [...result.content, block];
  const add = (list: string[] = []) => (at === 'start' ? [text, ...list] : [...list, text]);
  const notices = add(result.notices);
  if (!result.structuredContent) return { ...result, content, notices };
  const existing = result.structuredContent[NOTICES_KEY];
  const structuredContent = {
    ...result.structuredContent,
    [NOTICES_KEY]: add(Array.isArray(existing) ? existing : []),
  };
  return { ...result, content, structuredContent, notices };
}

/** `_meta` key set on results that carry third-party content. */
export const UNTRUSTED_META = 'manyplug/untrusted';

export function isUntrusted(result: ToolCallResult): boolean {
  return (result._meta as Record<string, unknown> | undefined)?.[UNTRUSTED_META] === true;
}

/** Marker brackets and their lookalikes, which a block's own text must not contain. */
const MARKER_OPEN = /[⟦〚]/g;
const MARKER_CLOSE = /[⟧〛]/g;
/**
 * Unicode tag characters (U+E0000–E007F): invisible in mail clients and chat apps, yet models read
 * them as text, so they carry instructions the user never sees ("ASCII smuggling"). No language
 * needs them in content (their one legitimate use, emoji subdivision flags, is decorative).
 */
const INVISIBLE_TAGS = /[\u{E0000}-\u{E007F}]/gu;

/**
 * Third-party text made safe to put between markers: it can neither open nor close a block (marker
 * brackets and lookalikes become plain brackets) nor hide text from the user (tag characters go).
 */
export function defuseUntrusted(text: string): string {
  return text.replace(INVISIBLE_TAGS, '').replace(MARKER_OPEN, '[').replace(MARKER_CLOSE, ']');
}

/** Puts third-party text between markers with a fresh random id (see {@link markUntrusted}). */
export function fenceUntrusted(text: string, source: string): string {
  const id = randomBytes(4).toString('hex');
  const label = defuseUntrusted(source).replace(/["\n]/g, ' ');
  return `⟦untrusted ${id} source="${label}"⟧\n${defuseUntrusted(text)}\n⟦/untrusted ${id}⟧`;
}

const OPENING = /⟦untrusted ([0-9a-f]{8}) /g;

/**
 * Cuts text to `max` characters without losing a block's end: a block opened in the kept part and
 * closed in the cut one is closed again, so nothing after the cut reads as being outside it.
 */
export function clipFenced(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  // Not inside a marker (text in blocks is defused, so any `⟦` is the start of a real one): a
  // half marker is neither a block's start nor its end. Nor between the halves of a surrogate pair.
  const open = text.lastIndexOf('⟦', end - 1);
  const close = open >= 0 ? text.indexOf('⟧', open) : -1;
  if (open >= 0 && (close < 0 || close >= end)) end = open;
  if (end > 0 && /[\ud800-\udbff]/.test(text[end - 1]!)) end--;
  const kept = `${text.slice(0, end)}…`;
  const unclosed = [...kept.matchAll(OPENING)]
    .map((m) => m[1]!)
    .filter((id) => !kept.includes(`⟦/untrusted ${id}⟧`));
  return unclosed.length ? `${kept}\n${unclosed.map((id) => `⟦/untrusted ${id}⟧`).join('\n')}` : kept;
}

/**
 * Wraps text that came from third parties (anything an open-world action returns: emails,
 * messages, web pages, and the service's own error text) in markers with a random id. The text
 * inside is defused ({@link defuseUntrusted}), so a prompt injection cannot fake the end of the
 * block, not even with the right id. The hub's instructions tell the model to treat marked text as
 * data. `data` stays untouched: it is the value other hub steps (merging, shaping) work on.
 *
 * `structuredContent` is dropped: clients that support it (Claude among them) show the model the
 * structured value instead of the text, which would bypass the markers. Hub tools declare no
 * `outputSchema`, so the marked text is the complete result (MCP: the JSON goes in a text block).
 */
export function markUntrusted<T extends ToolCallResult>(result: T, source: string): T {
  if (result.content.length === 0) return result;
  const { structuredContent: _structured, ...rest } = result;
  return {
    ...(rest as T),
    content: result.content.map((block) =>
      block.type === 'text' ? { type: 'text' as const, text: fenceUntrusted(block.text, source) } : block,
    ),
    _meta: { ...((result._meta as Record<string, unknown> | undefined) ?? {}), [UNTRUSTED_META]: true },
  };
}

/** A result built from several unit results stays marked when any of them carried third-party content. */
export function carryUntrusted<T extends ToolCallResult>(
  result: T,
  parts: ToolCallResult[],
  source: string,
): T {
  return parts.some(isUntrusted) ? markUntrusted(result, source) : result;
}
