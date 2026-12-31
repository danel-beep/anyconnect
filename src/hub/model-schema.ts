import type { JsonSchema } from '../connectors/sdk.js';

/**
 * Input schemas as the AI reads them. Every tool's schema goes into the model's context on every
 * turn (tools/list), into search results and into describe_tool, so it carries what helps the model
 * fill the arguments (types, enums, defaults, number ranges, patterns, descriptions) and nothing it
 * does not act on: bounds on string lengths and list sizes are safety caps (a 200,000-character
 * body, a 64-character id) the model never comes near, and some keywords allow anything anyway. The hub still enforces them: every call is
 * validated with the action's own schema before it runs (`parseToolInput`), and a value out of
 * bounds comes back as an "Invalid arguments" error the model can fix. Remote MCP servers validate
 * their own arguments the same way.
 *
 * Measured on the built-in connectors: ~7% of all schema tokens (2026-12-31).
 */
const VALIDATION_ONLY: ReadonlySet<string> = new Set(['minLength', 'maxLength', 'minItems', 'maxItems']);

/**
 * Keywords that allow everything, as zod writes them for a record of any values: object keys are
 * always strings, and an empty `additionalProperties` schema is the default. Saying nothing, they
 * cost tokens for nothing.
 */
function allowsAnything(key: string, value: unknown): boolean {
  if (key === 'additionalProperties') {
    return value === true || (isPlainObject(value) && Object.keys(value).length === 0);
  }
  if (key === 'propertyNames') {
    return isPlainObject(value) && Object.keys(value).length === 1 && value.type === 'string';
  }
  return false;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Keys whose value maps names to schemas: the names are data, never keywords to drop. */
const SCHEMA_MAPS: ReadonlySet<string> = new Set(['properties', 'patternProperties', '$defs', 'definitions']);

const cache = new WeakMap<object, JsonSchema>();

function strip(value: unknown, map: boolean): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map((v) => strip(v, false)));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!map && (VALIDATION_ONLY.has(key) || allowsAnything(key, entry))) continue;
    out[key] = strip(entry, !map && SCHEMA_MAPS.has(key));
  }
  // Frozen like the connector schemas it comes from: shared by every catalog built from them.
  return Object.freeze(out);
}

/**
 * The schema shown to the AI for `schema` (see above). Cached per schema object: connector schemas
 * are built once and the catalog is rebuilt on every MCP request.
 */
export function modelSchema(schema: JsonSchema): JsonSchema {
  let shown = cache.get(schema);
  if (!shown) {
    shown = strip(schema, false) as JsonSchema;
    cache.set(schema, shown);
  }
  return shown;
}
