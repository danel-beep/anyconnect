/**
 * Reading and writing keys that come from outside (dotted paths from an AI's `fields`, keys of a
 * service's JSON) without touching prototypes. `JSON.parse` turns `"__proto__"` into an own key,
 * and a plain `out[key] = value` with that key replaces the object's prototype; walking a path
 * through inherited properties (`__proto__.x`, `constructor.prototype.x`) reaches
 * `Object.prototype` itself, so one crafted response plus one crafted path would change every
 * object in the process. Only own properties are read, and keys are always defined, never assigned.
 *
 * Part of the connector SDK: no imports from app code.
 */

/** The object's own property `key`, or `undefined` (inherited properties are never read). */
export function ownValue(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** Sets `target[key]` as an own data property, even for `__proto__`. */
export function defineValue(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
