import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { getPath, pickFields as pickPaths } from '../../src/connectors/http/json-path.js';
import { render } from '../../src/connectors/http/template.js';
import { compact, decodeCursor, encodeCursor, pickFields } from '../../src/connectors/shape.js';
import { mergeAccounts } from '../../src/hub/merge.js';
import { afterPosition, decodeListCursor, encodeListCursor } from '../../src/hub/paging.js';
import { MAX_RESULT_DEPTH, normalizeResult, serialize } from '../../src/hub/result.js';
import { shapeData } from '../../src/hub/shaping.js';
import { check, deeplyNested, expectPrototypeClean, hostileJson, hostileKey } from './fuzz.js';

/**
 * JSON that services return (and the paths an AI picks from it with `fields`) flows through the
 * hub's shaping, merging and paging. None of it may throw, change `Object.prototype`, lose a key
 * because of its name, or overflow the stack on deep nesting.
 */

const path = fc
  .array(hostileKey, { minLength: 1, maxLength: 4 })
  .map((keys) => keys.join('.'))
  .filter((p) => p !== '');

afterEach(() => expectPrototypeClean());

describe('fuzz: service JSON and AI-chosen paths', () => {
  it('regression: a `__proto__` key in a response plus a `__proto__.x` field changed every object', async () => {
    const data = JSON.parse(
      '{"id":"1","__proto__":{"polluted":"yes"},"items":[{"id":"2","__proto__":{"polluted":"yes"}}]}',
    );
    shapeData(data, { maxTokens: 1000, fields: ['__proto__.polluted'] });
    pickFields(data, ['__proto__.polluted', 'constructor.prototype.polluted']);
    pickPaths(data, ['__proto__.polluted']);
    pickPaths(data.items, ['__proto__.polluted']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // The key is data like any other: it survives picking and compaction as an own key.
    expect(Object.hasOwn(pickFields(data, ['__proto__.polluted']) as object, '__proto__')).toBe(true);
    expect(JSON.stringify(compact(data))).toBe(JSON.stringify(data));
  });

  it('regression: deep nesting from a service no longer overflows the stack', async () => {
    const deep = deeplyNested(50_000);
    const result = normalizeResult(deep);
    expect(serialize(result.data)).toContain(`nested deeper than ${MAX_RESULT_DEPTH} levels`);
    expect(() => shapeData(result.data, { maxTokens: 500 })).not.toThrow();
    const raw = normalizeResult({ content: [{ type: 'text', text: 'x' }], structuredContent: { a: deep } });
    expect(() => shapeData(raw.structuredContent, { maxTokens: 500 })).not.toThrow();
    // Shallow data is passed through untouched (same object, no copy).
    const shallow = { a: [{ b: new Date(0) }] };
    expect(normalizeResult(shallow).data).toBe(shallow);
  });

  it('shapeData never throws, keeps the budget and the prototype clean', async () => {
    await check(
      400,
      hostileJson,
      fc.array(path, { maxLength: 3 }),
      fc.integer({ min: 50, max: 2000 }),
      (data, fields, max) => {
        const shaped = shapeData(normalizeResult(data).data, {
          maxTokens: max,
          ...(fields.length ? { fields } : {}),
        });
        expect(serialize(shaped.data).length).toBeLessThan(max * 4 + 400);
      },
    );
  });

  it('pickFields (SDK and manifest) only follows own keys and keeps the value at the path', async () => {
    await check(400, hostileJson, fc.array(path, { maxLength: 4 }), (data, fields) => {
      const picked = pickFields(data, fields);
      pickPaths(data, fields);
      if (typeof data !== 'object' || data === null || Array.isArray(data)) return;
      for (const field of fields) {
        const original = getPath(data, field);
        if (original !== undefined) expect(getPath(picked, field)).toBe(original);
      }
    });
  });

  it('compact keeps every non-empty key, whatever its name', async () => {
    await check(400, hostileJson, (data) => {
      const out = compact(data);
      const keys = (v: unknown): string[] =>
        typeof v === 'object' && v !== null
          ? Object.keys(v).flatMap((k) => [k, ...keys((v as never)[k])])
          : [];
      for (const key of keys(out)) expect(keys(data)).toContain(key);
    });
  });

  it('templates read only own keys of the scope', async () => {
    const template = fc.oneof(
      path.map((p) => `{{${p}}}`),
      fc.tuple(fc.string({ maxLength: 5 }), path).map(([s, p]) => `${s}{{ ${p} }}${s}`),
    );
    await check(300, fc.dictionary(hostileKey, template, { maxKeys: 4 }), hostileJson, (tpl, input) => {
      const out = render(tpl, { input, credentials: { token: 't' } });
      expect(serialize(out)).not.toContain('[native code]');
    });
  });

  it('cursors: any string decodes to an object or nothing, never throws', async () => {
    await check(
      300,
      fc.oneof(
        fc.string(),
        fc.base64String(),
        hostileJson.map((v) => encodeCursor({ v })),
      ),
      (cursor) => {
        const state = decodeCursor(cursor);
        expect(state === undefined || typeof state === 'object').toBe(true);
      },
    );
  });

  it('a hand-made list cursor is refused or safe to use', async () => {
    const position = fc.oneof(
      hostileJson,
      fc.record({ c: hostileJson, k: hostileJson, ids: hostileJson }, { requiredKeys: [] }),
    );
    const forged = fc
      .record({
        v: fc.constantFrom(1, '1', 2),
        q: fc.constant('fp'),
        a: fc.oneof(hostileJson, fc.dictionary(hostileKey, position)),
      })
      .map((c) => Buffer.from(JSON.stringify(c)).toString('base64url'));
    await check(400, forged, hostileJson, (cursor, item) => {
      const decoded = decodeListCursor(cursor, 'fp');
      if ('error' in decoded) return;
      expect(decodeListCursor(encodeListCursor(decoded), 'fp')).toEqual(decoded);
      for (const pos of Object.values(decoded.a)) {
        const record = typeof item === 'object' && item !== null && !Array.isArray(item) ? item : { id: 'x' };
        afterPosition(record as Record<string, unknown>, pos, { sortBy: 'date', sortOrder: 'desc' });
        afterPosition(record as Record<string, unknown>, pos, {});
      }
    });
  });

  it('merging results of several accounts never throws on any data', async () => {
    await check(
      200,
      fc.array(fc.tuple(fc.string({ maxLength: 6 }), hostileJson), { maxLength: 4 }),
      (parts) => {
        const outcomes = parts.map(([account, data]) => ({ account, result: normalizeResult(data) }));
        mergeAccounts(outcomes);
      },
    );
  });
});
