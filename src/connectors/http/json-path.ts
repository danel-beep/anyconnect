/**
 * Tiny dot-path helpers for reading and projecting JSON responses (`data.items`, `user.email`,
 * `items.0.id`). Deliberately not a query language: anything richer belongs in code.
 */

import { defineValue, ownValue } from '../own-keys.js';

/** The value at a dot path; only own properties are followed (see `own-keys.ts`). */
export function getPath(value: unknown, path: string | undefined): unknown {
  if (!path) return value;
  let current: unknown = value;
  for (const key of path.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      // Digits only: `Number('')` is 0 and `Number('1e0')` is 1, which would read the wrong item.
      current = /^(0|[1-9]\d*)$/.test(key) ? current[Number(key)] : undefined;
    } else if (typeof current === 'object') {
      current = ownValue(current, key);
    } else {
      return undefined;
    }
  }
  return current;
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) {
    let next = ownValue(node, key);
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      next = {};
      defineValue(node, key, next);
    }
    node = next as Record<string, unknown>;
  }
  defineValue(node, keys[keys.length - 1]!, value);
}

/** Keeps only the listed paths of an object (or of every item of an array), preserving nesting. */
export function pickFields(value: unknown, fields: string[] | undefined): unknown {
  if (!fields || fields.length === 0) return value;
  if (Array.isArray(value)) return value.map((item) => pickFields(item, fields));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const picked = getPath(value, field);
    if (picked !== undefined) setPath(out, field, picked);
  }
  return out;
}
