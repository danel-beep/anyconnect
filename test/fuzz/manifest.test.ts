import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { defineManifestConnector, ManifestError } from '../../src/connectors/manifest/compile.js';
import type { HttpManifestInput } from '../../src/connectors/manifest/schema.js';
import {
  type AccountContext,
  type ConnectorDefinition,
  ConnectorError,
  type FetchLike,
} from '../../src/connectors/sdk.js';
import { check, deeplyNested, expectPrototypeClean, hostileJson, hostileKey } from './fuzz.js';

/**
 * HTTP manifests (custom services a person describes as JSON) and the responses of the services
 * behind them. A manifest is accepted or refused with a reason; a response of any shape, status or
 * size becomes a result or a clean service error, never a crash.
 */

const BASE: HttpManifestInput = {
  id: 'svc',
  name: 'Service',
  description: 'A service',
  baseUrl: 'https://api.svc.example/v1',
  auth: { type: 'api_key', in: 'header', name: 'X-Api-Key' },
  errorMessagePaths: ['error.detail', 'message'],
  pagination: { type: 'cursor', param: 'after', nextPath: 'meta.next' },
  actions: [
    {
      name: 'list_items',
      description: 'Lists items.',
      input: { type: 'object', properties: { q: { type: 'string' } } },
      hints: { readOnly: true },
      request: { method: 'GET', path: '/items', query: { q: '{{input.q}}' } },
      response: { root: 'data', fields: ['id', 'title', 'owner.name'] },
      pagination: true,
    },
    {
      name: 'link_paged',
      description: 'Pages by Link header.',
      input: { type: 'object', properties: {} },
      hints: { readOnly: true },
      request: { method: 'GET', path: '/paged' },
      pagination: { type: 'link' },
    },
  ],
};

const path = fc.array(hostileKey, { minLength: 1, maxLength: 3 }).map((k) => k.join('.'));
const jsonSchema: fc.Arbitrary<unknown> = fc.letrec<{ s: unknown }>((tie) => ({
  s: fc.oneof(
    { depthSize: 'small' },
    hostileJson,
    fc.record(
      {
        type: fc.oneof(
          fc.constantFrom('object', 'string', 'integer', 'number', 'boolean', 'array', 'null'),
          hostileJson,
        ),
        properties: fc.dictionary(hostileKey, tie('s'), { maxKeys: 3 }),
        items: tie('s'),
        required: fc.oneof(fc.array(hostileKey, { maxLength: 2 }), hostileJson),
        enum: hostileJson,
        default: hostileJson,
        minLength: hostileJson,
        maximum: hostileJson,
        $ref: fc.constantFrom('#', '#/properties/a', 'http://x'),
      },
      { requiredKeys: [] },
    ),
  ),
})).s;

/** The base manifest with one part replaced by something hostile. */
const manifest = fc.oneof(
  hostileJson,
  fc.record({ root: path, fields: fc.array(path, { maxLength: 3 }) }).map(({ root, fields }) => ({
    ...BASE,
    actions: [{ ...BASE.actions[0]!, response: { root, fields } }],
  })),
  jsonSchema.map((input) => ({ ...BASE, actions: [{ ...BASE.actions[0]!, input }] })),
  fc
    .record({ path: fc.string(), query: fc.dictionary(hostileKey, fc.oneof(fc.string(), hostileJson)) })
    .map((request) => ({
      ...BASE,
      actions: [{ ...BASE.actions[0]!, request: { method: 'GET', ...request } }],
    })),
  fc.record({ id: fc.string(), baseUrl: fc.string(), name: hostileJson }).map((top) => ({ ...BASE, ...top })),
  fc
    .record({ nextPath: path, param: fc.string() })
    .map((p) => ({ ...BASE, pagination: { type: 'cursor', ...p } })),
);

function context(fetch: FetchLike): AccountContext<unknown, unknown> {
  return {
    account: { id: 'acc_1', name: 'work', label: 'Work' },
    config: {},
    credentials: { apiKey: 'k' },
    updateCredentials: async () => {},
    signal: new AbortController().signal,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    fetch,
    network: { lookup: () => {}, assertHostAllowed: () => {} },
  };
}

async function run(connector: ConnectorDefinition, action: string, input: unknown, fetch: FetchLike) {
  const definition = connector.actions.find((a) => a.name === action)!;
  const parsed = definition.input.safeParse(input);
  if (!parsed.success) return;
  const ctx = context(fetch);
  return definition.run(parsed.data, {
    ...ctx,
    config: connector.config.parse(ctx.config),
    credentials: connector.credentials.parse(ctx.credentials),
  });
}

describe('fuzz: HTTP manifests', () => {
  it('a manifest of any shape compiles or is refused with a reason', async () => {
    await check(400, manifest, (m) => {
      try {
        defineManifestConnector(m as HttpManifestInput);
      } catch (error) {
        if (!(error instanceof ManifestError || error instanceof ZodError)) throw error;
      }
      expectPrototypeClean();
    });
  });

  it('any response becomes a result or a service error', async () => {
    const connector = defineManifestConnector(BASE);
    const response = fc.record({
      status: fc.constantFrom(200, 201, 204, 301, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503),
      body: fc.oneof(
        fc.string(),
        hostileJson.map((v) => JSON.stringify(v) ?? ''),
        fc
          .record({
            data: hostileJson,
            meta: fc.record({ next: hostileJson }),
            error: hostileJson,
            message: hostileJson,
          })
          .map((v) => JSON.stringify(v)),
      ),
      contentType: fc.constantFrom(
        'application/json',
        'text/plain',
        'text/html',
        '',
        'application/json; charset=bogus',
      ),
      link: fc.option(fc.string(), { nil: undefined }),
      retryAfter: fc.option(fc.string(), { nil: undefined }),
    });
    await check(
      400,
      response,
      fc.constantFrom('list_items', 'link_paged'),
      hostileJson,
      async (r, action, input) => {
        let pages = 0;
        const fetch: FetchLike = async () => {
          // A next page that never ends must not loop forever.
          if (++pages > 50) throw new Error('too many pages');
          const headers: Record<string, string> = {};
          if (r.contentType) headers['content-type'] = r.contentType;
          if (r.link) headers.link = r.link.replace(/[^\x20-\x7e]/g, '');
          if (r.retryAfter) headers['retry-after'] = r.retryAfter.replace(/[^\x20-\x7e]/g, '');
          return new Response([204, 301].includes(r.status) ? null : r.body, { status: r.status, headers });
        };
        try {
          await run(connector, action, input, fetch);
        } catch (error) {
          if (!(error instanceof ConnectorError)) throw error;
        }
        expect(pages).toBeLessThanOrEqual(50);
        expectPrototypeClean();
      },
    );
  });

  it('regression: a deeply nested response is read without overflowing the stack', async () => {
    const connector = defineManifestConnector(BASE);
    const body = JSON.stringify({ data: deeplyNested(20_000) });
    await run(
      connector,
      'list_items',
      {},
      async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
    );
  });
});
