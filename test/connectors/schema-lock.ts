/**
 * The lock of what the hub keeps for each built-in service (`schema-lock.json`): the shape of an
 * account's settings and credentials, the OAuth scopes, and the actions with their arguments, at
 * the service's schema version (`connectors/migrations.ts`). Accounts, rules, triggers and held-back
 * calls saved with that shape must keep working, so a change that would break them needs a new
 * migration step; `schema-versions.test.ts` fails without one.
 *
 *   npm run connectors:lock   records the current shapes (refuses a breaking change without a step)
 *
 * See docs/CONNECTORS.md, «Версии схемы».
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createBuiltinRegistry } from '../../src/connectors/index.js';
import { schemaVersion } from '../../src/connectors/migrations.js';
import type { ConnectorDefinition, ConnectorMigration } from '../../src/connectors/sdk.js';

type Json = Record<string, unknown>;

export interface LockedConnector {
  version: number;
  config: Json;
  credentials: Json;
  scopes: string[];
  /** Actions by name: their argument names and the required ones. */
  actions: Record<string, { args: string[]; required: string[] }>;
}

export type Lock = Record<string, LockedConnector>;

export const LOCK_PATH = fileURLToPath(new URL('./schema-lock.json', import.meta.url));

/** Words for people and documentation only: changing them never breaks what was saved. */
const PROSE = new Set(['description', 'title', 'examples', '$schema', 'deprecated']);

function jsonSchema(schema: z.ZodType): Json {
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (!node || typeof node !== 'object') return node;
    return Object.fromEntries(
      Object.entries(node as Json)
        .filter(([key]) => !PROSE.has(key))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, key === 'properties' ? stripProps(value as Json) : strip(value)]),
    );
  };
  const stripProps = (props: Json) =>
    Object.fromEntries(
      Object.entries(props)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, strip(value)]),
    );
  return strip(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })) as Json;
}

export function lockOf(connector: ConnectorDefinition): LockedConnector {
  return {
    version: schemaVersion(connector),
    config: jsonSchema(connector.config),
    credentials: jsonSchema(connector.credentials),
    scopes: [...(connector.oauth?.scopes ?? [])].sort(),
    actions: Object.fromEntries(
      [...connector.actions]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((action) => {
          const schema = jsonSchema(action.input);
          return [
            action.name,
            {
              args: Object.keys((schema.properties as Json | undefined) ?? {}).sort(),
              required: [...((schema.required as string[] | undefined) ?? [])].sort(),
            },
          ];
        }),
    ),
  };
}

/** The built-in services as `npm run connectors:lock` sees them. */
export function builtinConnectors(): ConnectorDefinition[] {
  return createBuiltinRegistry().all();
}

export function readLock(): Lock {
  return JSON.parse(readFileSync(LOCK_PATH, 'utf8')) as Lock;
}

/**
 * Why values saved with `before` may not fit `after` (JSON Schema of an object, compared node by
 * node): a field removed or renamed, newly required, a narrower type, enum, limit or format.
 * Additions that old values already satisfy (a new optional field, a wider limit) are fine.
 */
export function breakingChanges(before: Json, after: Json, path = ''): string[] {
  const at = path || '(root)';
  const out: string[] = [];
  const keys = (v: unknown) => JSON.stringify(v);
  if (keys(before.type) !== keys(after.type))
    out.push(`${at}: type ${keys(before.type)} → ${keys(after.type)}`);
  for (const combinator of ['anyOf', 'oneOf', 'allOf', 'const', 'not']) {
    if (combinator in after && keys(before[combinator]) !== keys(after[combinator]))
      out.push(`${at}: ${combinator} changed`);
  }
  if (Array.isArray(after.enum)) {
    const gone = Array.isArray(before.enum)
      ? before.enum.filter((v) => !(after.enum as unknown[]).includes(v))
      : ['(any value)'];
    if (gone.length) out.push(`${at}: no longer accepts ${gone.map((v) => keys(v)).join(', ')}`);
  }
  for (const key of ['minLength', 'minimum', 'exclusiveMinimum', 'minItems', 'minProperties']) {
    const [a, b] = [before[key] as number | undefined, after[key] as number | undefined];
    if (b !== undefined && (a === undefined || b > a)) out.push(`${at}: ${key} ${a ?? '-'} → ${b}`);
  }
  for (const key of ['maxLength', 'maximum', 'exclusiveMaximum', 'maxItems', 'maxProperties']) {
    const [a, b] = [before[key] as number | undefined, after[key] as number | undefined];
    if (b !== undefined && (a === undefined || b < a)) out.push(`${at}: ${key} ${a ?? '-'} → ${b}`);
  }
  for (const key of ['pattern', 'format']) {
    if (after[key] !== undefined && after[key] !== before[key]) out.push(`${at}: ${key} changed`);
  }
  if (after.additionalProperties === false && before.additionalProperties !== false)
    out.push(`${at}: no longer accepts other fields`);
  const beforeProps = (before.properties as Json | undefined) ?? {};
  const afterProps = (after.properties as Json | undefined) ?? {};
  const wasRequired = new Set((before.required as string[] | undefined) ?? []);
  for (const name of Object.keys(beforeProps)) {
    if (!(name in afterProps)) out.push(`${path}${name}: removed (its saved values would be lost)`);
  }
  for (const name of (after.required as string[] | undefined) ?? []) {
    const prop = afterProps[name] as Json | undefined;
    if (!wasRequired.has(name) && prop?.default === undefined) out.push(`${path}${name}: now required`);
  }
  for (const [name, prop] of Object.entries(afterProps)) {
    if (name in beforeProps)
      out.push(...breakingChanges(beforeProps[name] as Json, prop as Json, `${path}${name}.`));
  }
  if (before.items && after.items)
    out.push(...breakingChanges(before.items as Json, after.items as Json, `${path}[].`));
  return out.map((line) => line.replace(/\.:/, ':'));
}

/** What saved rules and calls of `before` would miss in `after`, by kind. */
function changes(before: LockedConnector, after: LockedConnector) {
  const account = [
    ...breakingChanges(before.config, after.config).map((l) => `config ${l}`),
    ...breakingChanges(before.credentials, after.credentials).map((l) => `credentials ${l}`),
  ];
  const scopes = after.scopes.filter((s) => !before.scopes.includes(s));
  const actions = Object.keys(before.actions).filter((name) => !(name in after.actions));
  const inputs: Record<string, string[]> = {};
  for (const [name, args] of Object.entries(after.actions)) {
    const old = before.actions[name];
    if (!old) continue;
    const lines = [
      ...old.args.filter((a) => !args.args.includes(a)).map((a) => `argument ${a} removed`),
      ...args.required.filter((a) => !old.required.includes(a)).map((a) => `argument ${a} now required`),
    ];
    if (lines.length) inputs[name] = lines;
  }
  return { account, scopes, actions, inputs };
}

/** Whether the steps taken since the locked version cover what changed. */
function uncovered(id: string, steps: ConnectorMigration[], found: ReturnType<typeof changes>): string[] {
  const out: string[] = [];
  if (found.account.length && !steps.some((s) => s.account))
    out.push(
      `${id}: accounts saved before no longer fit and no step has \`account\`: ${found.account.join('; ')}`,
    );
  const scoped = new Set(steps.flatMap((s) => s.addedScopes ?? []));
  const missing = found.scopes.filter((s) => !scoped.has(s));
  if (missing.length)
    // Counted, not named: scope values come from the OAuth setup, which code scanning treats as secret.
    out.push(
      `${id}: ${missing.length} new OAuth scope(s) of \`oauth.scopes\` not in any step's \`addedScopes\``,
    );
  const moved = new Set(
    steps.flatMap((s) => [...Object.keys(s.renamedActions ?? {}), ...(s.removedActions ?? [])]),
  );
  const gone = found.actions.filter((a) => !moved.has(a));
  if (gone.length)
    out.push(`${id}: actions gone without \`renamedActions\` / \`removedActions\`: ${gone.join(', ')}`);
  for (const [action, lines] of Object.entries(found.inputs)) {
    if (!steps.some((s) => s.inputs?.[action]))
      out.push(
        `${id}.${action}: saved arguments no longer fit and no step has \`inputs.${action}\`: ${lines.join('; ')}`,
      );
  }
  return out;
}

/**
 * Compares the services with the lock. `problems` are changes that would break what was saved
 * (they need a migration step); `next` is the lock as `npm run connectors:lock` would write it.
 */
export function checkLock(lock: Lock, connectors: ConnectorDefinition[]): { problems: string[]; next: Lock } {
  const problems: string[] = [];
  const next: Lock = {};
  for (const connector of [...connectors].sort((a, b) => a.id.localeCompare(b.id))) {
    const now = lockOf(connector);
    next[connector.id] = now;
    const locked = lock[connector.id];
    if (!locked) continue; // a new service: nothing was saved with an older shape
    if (now.version < locked.version) {
      problems.push(
        `${connector.id}: schema version went down (${locked.version} → ${now.version}); steps are never removed`,
      );
      continue;
    }
    const steps = (connector.migrations ?? []).slice(locked.version - 1);
    const found = changes(locked, now);
    if (now.version === locked.version) {
      const lines = [
        ...found.account,
        ...(found.scopes.length ? [`${found.scopes.length} new OAuth scope(s) in \`oauth.scopes\``] : []),
        ...found.actions.map((a) => `action ${a} removed or renamed`),
        ...Object.entries(found.inputs).flatMap(([a, l]) => l.map((x) => `${a}: ${x}`)),
      ];
      if (lines.length)
        problems.push(
          `${connector.id}: what accounts, rules and saved calls hold would break: ${lines.join('; ')}. ` +
            'Add a step to its `migrations` (docs/CONNECTORS.md, «Версии схемы») and an old account to test/connectors/legacy-accounts.ts.',
        );
    } else problems.push(...uncovered(connector.id, steps, found));
  }
  return { problems, next };
}

export const stringifyLock = (lock: Lock) => `${JSON.stringify(lock, null, 2)}\n`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let current: Lock = {};
  try {
    current = readLock();
  } catch {
    // First lock.
  }
  const { problems, next } = checkLock(current, builtinConnectors());
  if (problems.length) {
    // The details come from the test: code scanning treats anything read next to OAuth settings as
    // secret, so this script does not print them.
    console.error(
      `Not written: ${problems.length} change(s) need a migration step first. ` +
        'See them with: npx vitest run test/connectors/schema-versions.test.ts',
    );
    process.exit(1);
  }
  writeFileSync(LOCK_PATH, stringifyLock(next));
  console.log(`Wrote ${LOCK_PATH} (${Object.keys(next).length} services).`);
}
