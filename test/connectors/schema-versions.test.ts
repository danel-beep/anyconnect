import { describe, expect, it } from 'vitest';
import {
  currentActionName,
  schemaVersion,
  upgradeAccount,
  upgradeInput,
} from '../../src/connectors/migrations.js';
import type { ConnectorDefinition } from '../../src/connectors/sdk.js';
import { parseToolInput } from '../../src/hub/input.js';
import { LEGACY_ACCOUNTS } from './legacy-accounts.js';
import { breakingChanges, builtinConnectors, checkLock, readLock } from './schema-lock.js';

/**
 * Accounts, rules, triggers and held-back calls saved by earlier releases keep working after a
 * service changes (docs/CONNECTORS.md, «Версии схемы»): a breaking change needs a migration step,
 * and every older schema version has an old account here that the step carries over.
 */
const connectors = builtinConnectors();
const byId = new Map(connectors.map((c) => [c.id, c]));

describe('connector schema versions', () => {
  it('needs a migration step for every change that would break what was saved', () => {
    const { problems } = checkLock(readLock(), connectors);
    expect(problems, problems.join('\n\n')).toEqual([]);
  });

  it('keeps the lock current (run `npm run connectors:lock` after a change)', () => {
    const { next } = checkLock(readLock(), connectors);
    expect(readLock()).toEqual(next);
  });

  it('has an old account for every older schema version of every service', () => {
    const missing = connectors.flatMap((c) =>
      Array.from({ length: schemaVersion(c) - 1 }, (_, i) => i + 1)
        .filter((v) => !LEGACY_ACCOUNTS.some((a) => a.connector === c.id && (a.version ?? 1) === v))
        .map((v) => `${c.id} v${v}`),
    );
    expect(missing, 'add them to test/connectors/legacy-accounts.ts').toEqual([]);
  });

  it('gives every step a note and keeps renames pointing at actions that exist', () => {
    for (const c of connectors) {
      for (const step of c.migrations ?? []) {
        expect(step.note.length, c.id).toBeGreaterThan(10);
        for (const name of Object.values(step.renamedActions ?? {})) {
          const now = currentActionName(c, name);
          expect(now && c.actions.some((a) => a.name === now), `${c.id}: ${name}`).toBe(true);
        }
        for (const name of Object.keys(step.inputs ?? {})) {
          const now = currentActionName(c, name);
          expect(now && c.actions.some((a) => a.name === now), `${c.id}: inputs.${name}`).toBe(true);
        }
      }
    }
  });

  describe.each(LEGACY_ACCOUNTS.map((a) => [`${a.connector} (${a.savedBy})`, a] as const))(
    '%s',
    (_, legacy) => {
      const connector = byId.get(legacy.connector) as ConnectorDefinition;

      it('is carried over or asks for a new sign-in', () => {
        expect(connector).toBeDefined();
        const result = upgradeAccount(connector, legacy.version, {
          config: legacy.config,
          credentials: legacy.credentials,
        });
        if (legacy.expect === 'works') {
          expect(result.ok, result.ok ? '' : result.reason).toBe(true);
          if (!result.ok) return;
          expect(result.version).toBe(schemaVersion(connector));
          expect(connector.config.safeParse(result.stored.config).success).toBe(true);
          expect(connector.credentials.safeParse(result.stored.credentials).success).toBe(true);
          // Running the steps again (deploys overlap) changes nothing.
          expect(upgradeAccount(connector, legacy.version, result.stored)).toEqual(result);
        } else {
          expect(result.ok).toBe(false);
          if (!result.ok) expect(result.reason).toMatch(legacy.expect.reconnect);
        }
      });

      it.runIf(legacy.calls?.length)('keeps its saved calls valid', () => {
        for (const call of legacy.calls ?? []) {
          const name = currentActionName(connector, call.action);
          const action = connector.actions.find((a) => a.name === name);
          expect(action, call.action).toBeDefined();
          const input = upgradeInput(connector, action!.name, call.input);
          if (call.upgraded) expect(input).toEqual(call.upgraded);
          expect(upgradeInput(connector, action!.name, input), 'upgrades twice the same').toEqual(input);
          const parsed = parseToolInput(action!.input, input);
          expect(parsed.success, parsed.success ? '' : String(parsed.error)).toBe(true);
        }
      });
    },
  );
});

describe('breaking change rules', () => {
  const object = (properties: Record<string, unknown>, required: string[] = []) => ({
    type: 'object',
    properties,
    required,
  });
  const str = { type: 'string' };

  it('lets old values through additions and wider limits', () => {
    expect(breakingChanges(object({ a: str }), object({ a: str, b: str }))).toEqual([]);
    expect(
      breakingChanges(object({ a: { ...str, maxLength: 5 } }), object({ a: { ...str, maxLength: 9 } })),
    ).toEqual([]);
    expect(
      breakingChanges(
        object({ a: { type: 'string', enum: ['x'] } }),
        object({ a: { type: 'string', enum: ['x', 'y'] } }),
      ),
    ).toEqual([]);
    expect(breakingChanges(object({}), object({ b: { ...str, default: 'x' } }, ['b']))).toEqual([]);
  });

  it('flags what old values would not fit', () => {
    expect(breakingChanges(object({ a: str }), object({}))).toEqual([
      'a: removed (its saved values would be lost)',
    ]);
    expect(breakingChanges(object({}), object({ b: str }, ['b']))).toEqual(['b: now required']);
    expect(breakingChanges(object({ a: str }), object({ a: str }, ['a']))).toEqual(['a: now required']);
    expect(breakingChanges(object({ a: str }), object({ a: { type: 'number' } }))).toEqual([
      'a: type "string" → "number"',
    ]);
    expect(
      breakingChanges(
        object({ a: { type: 'string', enum: ['x', 'y'] } }),
        object({ a: { type: 'string', enum: ['x'] } }),
      ),
    ).toEqual(['a: no longer accepts "y"']);
    expect(breakingChanges(object({ a: str }), object({ a: { ...str, minLength: 20 } }))).toEqual([
      'a: minLength - → 20',
    ]);
    expect(breakingChanges(object({ n: object({ x: str }) }), object({ n: object({}) }))).toEqual([
      'n.x: removed (its saved values would be lost)',
    ]);
  });
});
