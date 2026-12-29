/**
 * Response-shaping helpers for connectors. Every token a tool result spends is context the AI
 * cannot use for the task, so connectors should return only what is useful: plain text instead of
 * HTML, a page of items with a cursor instead of everything, selected fields instead of raw API
 * objects. The hub applies a final size budget to every result as well (see `src/hub/shaping.ts`),
 * but shaping at the source keeps the most relevant data.
 *
 * Part of the connector SDK: no imports from app code.
 */

import { defineValue, ownValue } from './own-keys.js';

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  laquo: '«',
  raquo: '»',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code =
        entity[1] === 'x' || entity[1] === 'X'
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

// Tag patterns stop at the next `<` instead of running to the next `>`: on text full of `<`
// without a `>` (hostile or broken HTML), `[^>]*` would scan to the end from every `<` and make
// the conversion quadratic — seconds on a large mail body.
const BLOCK_TAGS =
  /<\/?(p|div|br|li|ul|ol|tr|table|h[1-6]|blockquote|section|article|header|footer|pre|hr)\b[^<>]*>/gi;
const LINK_OPEN = /<a\b([^<>]*)>/gi;
const HREF = /\bhref\s*=\s*["']([^"']+)["']/i;
const DROPPED_OPEN = /<(script|style|head|svg)\b/gi;

/**
 * Finds the end of each element that starts at a match of `open` (`close(name)` finds its closing
 * tag from a position) and hands the span to `replace`. Linear on any input: once a closing tag is
 * missing after one position, it is missing after every later one, so the search is not repeated —
 * a lazy regex (`<script[\s\S]*?</script>`) rescans the rest of the text from every unclosed tag.
 */
function replaceElements(
  html: string,
  open: RegExp,
  closeOf: (match: RegExpExecArray) => string,
  replace: (match: RegExpExecArray, inner: string) => string,
): string {
  const missing = new Set<string>();
  const out: string[] = [];
  let last = 0;
  open.lastIndex = 0;
  for (let match = open.exec(html); match; match = open.exec(html)) {
    const closing = closeOf(match);
    const key = closing.toLowerCase();
    if (missing.has(key)) continue;
    const start = match.index + match[0].length;
    const end = indexOfIgnoreCase(html, closing, start);
    if (end < 0) {
      missing.add(key);
      continue;
    }
    out.push(html.slice(last, match.index), replace(match, html.slice(start, end)));
    last = end + closing.length;
    open.lastIndex = last;
  }
  out.push(html.slice(last));
  return out.join('');
}

/**
 * Removes every tag (`<` + anything but `<`/`>` + `>`) and every `<` left over, in one pass. A `<`
 * that is not a tag is half of one (`<scr<b>ipt>` must not become `<script>` once `<b>` goes); a
 * real `<` in HTML is written `&lt;` and is decoded afterwards. Linear: the next `>` is looked up
 * again only once the scan has passed it.
 */
function stripTags(text: string): string {
  let out = '';
  let from = 0;
  let nextGt = -2;
  for (let lt = text.indexOf('<'); lt >= 0; lt = text.indexOf('<', from)) {
    out += text.slice(from, lt);
    if (nextGt !== -1 && nextGt <= lt) nextGt = text.indexOf('>', lt + 1);
    const nextLt = text.indexOf('<', lt + 1);
    const isTag = nextGt > lt + 1 && (nextLt < 0 || nextLt > nextGt);
    from = isTag ? nextGt + 1 : lt + 1;
  }
  return out + text.slice(from);
}

function indexOfIgnoreCase(text: string, needle: string, from: number): number {
  const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'), 'gi');
  re.lastIndex = from;
  return re.exec(text)?.index ?? -1;
}

/**
 * Converts HTML (emails, rich-text fields) to readable plain text: drops scripts, styles and
 * comments, keeps paragraphs and list items as lines, keeps link targets as `text (url)`.
 * Linear in the size of the input, whatever it holds.
 */
export function htmlToText(html: string, options: { maxLength?: number } = {}): string {
  let text = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  text = replaceElements(
    text,
    DROPPED_OPEN,
    (m) => `</${m[1]}>`,
    () => '',
  );
  text = replaceElements(
    text,
    LINK_OPEN,
    () => '</a>',
    (m, inner) => {
      const href = HREF.exec(m[1] ?? '')?.[1];
      const label = stripTags(inner).trim();
      if (!href) return `${m[0]}${inner}</a>`;
      if (!label || label === href || href.startsWith('mailto:') || href.startsWith('#')) return label;
      return `${label} (${href})`;
    },
  )
    .replace(/<\/li\s*>/gi, '')
    .replace(/<li\b[^<>]*>/gi, '\n- ')
    .replace(BLOCK_TAGS, '\n');
  text = stripTags(text);
  text = decodeEntities(text)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n') // spaces are single after the line above
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return options.maxLength ? truncateText(text, options.maxLength) : text;
}

// Characters that render as nothing: format controls, joiners, fillers, soft hyphens, bidi controls.
// Marketing mail pads its preview text with long runs of them (often mixed with no-break spaces),
// which costs tokens and says nothing. Zero-width joiners (U+200C, U+200D) are kept between two
// visible characters, where they shape emoji sequences and some scripts.
const INVISIBLE = '­͏؜ᅟᅠ឴឵᠋-᠏​‎‏‪-‮⁠-⁤⁦-⁯ㅤ﻿ﾠ';
const JOINERS = '‌‍';
// Spaces other than the plain one: no-break, figure, thin, ideographic…
const ODD_SPACES = '   -   　';
/** Characters that make a run of blanks worth rewriting. */
const SPECIAL = new RegExp(`[${INVISIBLE}${JOINERS}${ODD_SPACES}]`, 'u');
/**
 * A maximal run of blank characters. One greedy character class, so matching stays linear: a
 * pattern that looks for a special character inside a run (`[blank]*[special][blank]*`) backtracks
 * over every plain run and took seconds on a body of spaces or tabs.
 */
const BLANK_RUN = new RegExp(`[\\s${INVISIBLE}${JOINERS}]+`, 'gu');
const LONE_JOINER = new RegExp(`^[${JOINERS}]$`);

/**
 * Removes characters that render as nothing and turns runs of odd spaces into one plain space (a
 * newline when the run held one). Plain spaces and indentation are left alone, so code keeps its
 * layout. The hub applies it to every result (`src/hub/shaping.ts`).
 */
export function stripInvisible(text: string): string {
  if (!SPECIAL.test(text)) return text;
  return text.replace(BLANK_RUN, (run: string, offset: number) => {
    if (!SPECIAL.test(run)) return run;
    const atEdge = offset === 0 || offset + run.length === text.length;
    if (LONE_JOINER.test(run)) return atEdge ? '' : run;
    const lines = run.split('\n').length - 1;
    if (lines > 0) return '\n'.repeat(Math.min(lines, 2));
    const blank = [...run].some((c) => /\s/u.test(c) && c !== '\ufeff');
    return blank && !atEdge ? ' ' : '';
  });
}

/** One clean line: invisible characters removed, all whitespace collapsed to single spaces. */
export function cleanLine(text: string): string {
  return stripInvisible(text).replace(/\s+/g, ' ').trim();
}

/** A short preview of a message (search results): one clean line, at most `max` characters. */
export function snippetText(text: string, max = 200): string {
  const line = cleanLine(text);
  if (line.length <= max) return line;
  let cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  if (space > max * 0.8) cut = cut.slice(0, space);
  return `${cut.trimEnd()}…`;
}

/** Cuts text to `max` characters on a word boundary and says how much was left out. */
export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  if (space > max * 0.8) cut = cut.slice(0, space);
  return `${cut}… [+${text.length - cut.length} chars]`;
}

function getPath(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) current = ownValue(current, key);
  return current;
}

function setPath(target: Record<string, unknown>, path: string[], value: unknown): void {
  let current = target;
  for (const key of path.slice(0, -1)) {
    let next = ownValue(current, key);
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      next = {};
      defineValue(current, key, next);
    }
    current = next as Record<string, unknown>;
  }
  defineValue(current, path[path.length - 1]!, value);
}

function pickOne(value: unknown, paths: string[][]): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const path of paths) {
    const picked = getPath(value, path);
    if (picked !== undefined) setPath(out, path, picked);
  }
  return out;
}

/**
 * Keeps only the given fields (dotted paths like `from.email`) of an object, of every object in an
 * array, or of every item in a `{ items: [...] }` page. `id` is always kept so items stay addressable.
 */
export function pickFields<T>(value: T, fields: readonly string[]): T {
  const paths = [...new Set(['id', ...fields])].map((f) => f.split('.'));
  if (Array.isArray(value)) return value.map((item) => pickOne(item, paths)) as T;
  if (typeof value === 'object' && value !== null && Array.isArray((value as { items?: unknown }).items)) {
    const page = value as unknown as { items: unknown[] };
    return { ...page, items: page.items.map((item) => pickOne(item, paths)) } as T;
  }
  return pickOne(value, paths) as T;
}

/** The canonical page shape for list results. */
export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` to get the next page; absent on the last page. */
  nextCursor?: string;
  /** Total matches, when the service reports it. */
  total?: number;
}

/** Builds a page, dropping an empty cursor so the AI is not told there is more when there is not. */
export function page<T>(items: T[], options: { nextCursor?: string | null; total?: number } = {}): Page<T> {
  return {
    items,
    ...(options.nextCursor ? { nextCursor: options.nextCursor } : {}),
    ...(options.total !== undefined ? { total: options.total } : {}),
  };
}

/** Opaque cursor helpers: connectors keep any state (offset, API page token) inside the cursor. */
export function encodeCursor(state: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(state)).toString('base64url');
}

export function decodeCursor<T extends Record<string, unknown>>(cursor: string | undefined): T | undefined {
  if (!cursor) return undefined;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

/** Removes `null`, `undefined`, empty strings and empty arrays/objects, recursively. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact).filter((v) => !isEmpty(v)) as T;
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const next = compact(entry);
      if (!isEmpty(next)) defineValue(out, key, next);
    }
    return out as T;
  }
  return value;
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.keys(value as object).length === 0;
  }
  return false;
}
