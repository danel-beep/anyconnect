import { describe, expect, it } from 'vitest';
import { createBuiltinRegistry } from '../src/connectors/index.js';
import type { AccountRow } from '../src/core/accounts.js';
import { buildCatalog, DEFAULT_PROFILE, MAX_INSTRUCTIONS_CHARS } from '../src/hub/catalog.js';
import { modelSchema } from '../src/hub/model-schema.js';
import { SETUP_CONNECTOR } from '../src/hub/setup-tools.js';
import { estimateTokens, toolListTokens } from '../src/hub/tokens.js';

/**
 * The token budget of the catalog: what the AI reads before it does anything, for a workspace with
 * 1, 5 and 20 of the built-in services (two accounts each). `tools/list` is capped by the listing
 * budget whatever is connected; the budgets on every tool together (what search results, describe
 * and a "list every tool" setting show) catch descriptions and schemas that grow. Raise a number
 * only for a reason the AI gains from, and say it in the PR.
 */
const registry = createBuiltinRegistry();
const now = new Date();

const SERVICES = {
  1: ['gmail'],
  5: ['gmail', 'gcal', 'telegram', 'slack', 'notion'],
  20: [
    ...['gmail', 'gcal', 'telegram', 'slack', 'notion', 'outlook', 'gdrive', 'gsheets', 'github', 'jira'],
    ...[
      'linear',
      'todoist',
      'trello',
      'hubspot',
      'stripe',
      'zoom',
      'asana',
      'whatsapp',
      'calendly',
      'clickup',
    ],
  ],
} as const;

/**
 * Every tool of the catalog together, in estimated tokens: 2% over what they cost on 2026-12-31
 * (10,098 / 17,927 / 43,369 before that day's trim, 9,342 / 16,755 / 40,598 after).
 */
const ALL_TOOLS_BUDGET = { 1: 9_550, 5: 17_100, 20: 41_400 } as const;
/**
 * No single tool (description + schema) may cost more than this. The heaviest are the trigger
 * tools (~1,300: what an automation may do on its own needs every rule spelled out); a service
 * tool is under 550.
 */
const MAX_TOOL_TOKENS = 1_350;

function accounts(services: readonly string[]): AccountRow[] {
  return services.flatMap((connectorId) =>
    ['personal', 'work'].map((name, i) => ({
      id: `acc_${connectorId}_${name}`,
      workspaceId: 'wsp_1',
      connectorId,
      name: i === 0 ? connectorId : `${connectorId}_2`,
      label: i === 0 ? `ann@${connectorId}.example` : 'Work',
      description: null,
      config: {},
      dataKeyEncrypted: null,
      credentialsEncrypted: null,
      schemaVersion: null,
      enabled: true,
      status: 'active' as const,
      statusMessage: null,
      settings: {},
      metadata: { identity: i === 0 ? `ann@${connectorId}.example` : `ann.work@${connectorId}.example` },
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
      ownerUserId: null,
      checkedAt: null,
      reauthNotifiedAt: null,
      revision: 0,
    })),
  );
}

const catalogFor = (services: readonly string[]) =>
  buildCatalog({ connectors: registry.all(), accounts: accounts(services), setup: SETUP_CONNECTOR });

describe('the token budget of the catalog', () => {
  const rows: string[] = [];

  it.each([1, 5, 20] as const)(
    '%i services: tools/list, instructions and every tool fit their budgets',
    (n) => {
      expect(SERVICES[n]).toHaveLength(n);
      for (const id of SERVICES[n])
        expect(
          registry.all().some((c) => c.id === id),
          id,
        ).toBe(true);
      const catalog = catalogFor(SERVICES[n]);
      const listed = toolListTokens(catalog.listed);
      const all = toolListTokens(catalog.tools);
      const instructions = estimateTokens(catalog.instructions);
      rows.push(
        `${String(n).padStart(2)} services: tools/list ${listed} (${catalog.listed.length}/${catalog.tools.length} tools, ${catalog.listing}), instructions ${instructions}, every tool ${all}`,
      );
      expect(listed).toBeLessThanOrEqual(DEFAULT_PROFILE.tokenBudget);
      expect(catalog.instructions.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS_CHARS);
      expect(all).toBeLessThanOrEqual(ALL_TOOLS_BUDGET[n]);
      if (n === 20) console.info(`[catalog tokens]\n  ${rows.join('\n  ')}`);
    },
  );

  it(`keeps every tool under ${MAX_TOOL_TOKENS} tokens`, () => {
    const catalog = catalogFor(registry.all().map((c) => c.id));
    const heavy = catalog.tools
      .map((tool) => ({ name: tool.name, tokens: toolListTokens([tool]) }))
      .filter((t) => t.tokens > MAX_TOOL_TOKENS);
    expect(heavy).toEqual([]);
  });

  it('shows schemas without length and count bounds, which the hub still enforces', () => {
    const catalog = catalogFor(registry.all().map((c) => c.id));
    const bounded = catalog.tools.filter(
      (tool) =>
        tool.target.kind !== 'builtin' && /"(min|max)(Length|Items)"/.test(JSON.stringify(tool.inputSchema)),
    );
    expect(bounded.map((t) => t.name)).toEqual([]);
    // The connector's own schema keeps them: calls are validated with it before anything runs.
    const gmail = registry.all().find((c) => c.id === 'gmail')!;
    const send = gmail.actions.find((a) => a.name === 'send')!;
    expect(send.input.safeParse({ to: [], body: 'x' }).success).toBe(false);
  });
});

describe('modelSchema', () => {
  it('drops length and count bounds and no-op keywords, keeps properties of the same name, ranges and patterns', () => {
    const schema = {
      type: 'object',
      properties: {
        maxLength: { type: 'integer', minimum: 1, maximum: 50, description: 'a property, not a keyword' },
        name: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[a-z]+$' },
        to: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', maxLength: 320 } },
        either: { anyOf: [{ type: 'string', maxLength: 5 }, { type: 'null' }] },
        args: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: {} },
        counts: {
          type: 'object',
          propertyNames: { type: 'string' },
          additionalProperties: { type: 'number' },
        },
      },
      required: ['to'],
    };
    expect(modelSchema(schema)).toEqual({
      type: 'object',
      properties: {
        maxLength: { type: 'integer', minimum: 1, maximum: 50, description: 'a property, not a keyword' },
        name: { type: 'string', pattern: '^[a-z]+$' },
        to: { type: 'array', items: { type: 'string' } },
        either: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        // Keywords that allow anything say nothing; a schema for the values stays.
        args: { type: 'object' },
        counts: { type: 'object', additionalProperties: { type: 'number' } },
      },
      required: ['to'],
    });
    // Built once per connector schema and shared by every catalog: the same frozen object.
    expect(modelSchema(schema)).toBe(modelSchema(schema));
    expect(Object.isFrozen(modelSchema(schema))).toBe(true);
  });
});
