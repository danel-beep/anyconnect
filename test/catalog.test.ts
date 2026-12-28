import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import demo from '../src/connectors/builtin/demo.js';
import { ConnectorRegistry } from '../src/connectors/registry.js';
import { defineConnector } from '../src/connectors/sdk.js';
import type { AccountRow } from '../src/core/accounts.js';
import { buildCatalog, MAX_TOOL_NAME } from '../src/hub/catalog.js';

function account(partial: Partial<AccountRow> & { name: string }): AccountRow {
  const now = new Date();
  return {
    id: `acc_${partial.name}`,
    workspaceId: 'wsp_1',
    connectorId: 'demo',
    label: partial.name.toUpperCase(),
    description: null,
    config: {},
    dataKeyEncrypted: null,
    credentialsEncrypted: null,
    schemaVersion: null,
    enabled: true,
    status: 'active',
    statusMessage: null,
    settings: {},
    metadata: {},
    createdAt: now,
    updatedAt: now,
    lastUsedAt: null,
    ownerUserId: null,
    checkedAt: null,
    reauthNotifiedAt: null,
    revision: 0,
    ...partial,
  };
}

describe('tool catalog', () => {
  it('always exposes the hub tools, even with no accounts', () => {
    const catalog = buildCatalog({ connectors: [demo], accounts: [] });
    expect(catalog.listed.map((t) => t.name)).toEqual(['manyplug_list_accounts', 'manyplug_call_tools']);
    expect(catalog.listing).toBe('direct');
    expect(catalog.instructions).toContain('No services are connected');
  });

  it('groups accounts into one tool per action with an account argument', () => {
    const catalog = buildCatalog({
      connectors: [demo],
      accounts: [account({ name: 'work', metadata: { identity: 'me@work' } }), account({ name: 'home' })],
    });
    const echo = catalog.tools.find((t) => t.name === 'demo_echo')!;
    const props = echo.inputSchema.properties as Record<string, { enum?: string[]; description?: string }>;
    expect(Object.keys(props)[0]).toBe('account');
    // Read tools default to every account at once.
    expect(props.account!.enum).toEqual(['work', 'home', 'all']);
    expect(props.account!.description).toContain('me@work');
    expect(echo.inputSchema.required).toEqual(['message']);
    expect(echo.target).toMatchObject({ kind: 'action', fanOut: true });
    expect(catalog.instructions).toContain('Demo (demo)');
    // One service: no unified tools, so the instructions do not send the AI looking for them.
    expect(catalog.instructions).not.toContain('Unified tools');
  });

  it('makes the account argument optional when only one account exists', () => {
    const catalog = buildCatalog({ connectors: [demo], accounts: [account({ name: 'solo' })] });
    const echo = catalog.tools.find((t) => t.name === 'demo_echo')!;
    expect(echo.inputSchema.required).toEqual(['message']);
  });

  it('can expose one tool per account instead', () => {
    const catalog = buildCatalog({
      connectors: [demo],
      accounts: [account({ name: 'work' }), account({ name: 'home' })],
      mode: 'per_account',
    });
    const names = catalog.tools.map((t) => t.name);
    expect(names).toContain('demo_work_echo');
    expect(names).toContain('demo_home_echo');
    const tool = catalog.tools.find((t) => t.name === 'demo_work_echo')!;
    expect((tool.inputSchema.properties as Record<string, unknown>).account).toBeUndefined();
  });

  it('hides disabled accounts and per-account disabled actions', () => {
    const catalog = buildCatalog({
      connectors: [demo],
      accounts: [
        account({ name: 'work', settings: { disabledActions: ['fail'] } }),
        account({ name: 'old', enabled: false }),
      ],
    });
    expect(catalog.tools.some((t) => t.name === 'demo_fail')).toBe(false);
    const echo = catalog.tools.find((t) => t.name === 'demo_echo')!;
    expect((echo.inputSchema.properties as Record<string, { enum: string[] }>).account!.enum).toEqual([
      'work',
    ]);
  });

  it('lists only what the access rules allow, per action and per account', () => {
    const work = account({ name: 'work' });
    const home = account({ name: 'home' });
    const locked = account({ name: 'locked' });
    // home may only echo; locked may do nothing; work may do everything but fail.
    const allow = (_c: unknown, action: { name: string }, acc?: AccountRow) =>
      acc?.name === 'work' ? action.name !== 'fail' : acc?.name === 'home' && action.name === 'echo';
    for (const mode of ['grouped', 'per_account'] as const) {
      const catalog = buildCatalog({ connectors: [demo], accounts: [work, home, locked], allow, mode });
      const targets = catalog.tools.flatMap(({ target }) =>
        target.kind === 'action' ? target.accounts.map((a) => `${target.action}@${a.name}`) : [],
      );
      expect(targets.sort()).toEqual(['account_info@work', 'echo@home', 'echo@work']);
      // An account the caller may not use at all is not even named.
      expect(catalog.services.flatMap((s) => s.accounts.map((a) => a.name)).sort()).toEqual(['home', 'work']);
      expect(catalog.instructions).not.toContain('locked');
    }
  });

  it('keeps setup tools the rules forbid out of the list', () => {
    const setup = defineConnector({
      id: 'manyplug',
      name: 'Manyplug',
      description: 'Setup',
      version: '1',
      actions: (action) => [
        action({
          name: 'list',
          description: 'List',
          input: z.object({}),
          hints: { readOnly: true },
          run: () => 1,
        }),
        action({
          name: 'remove',
          description: 'Remove',
          input: z.object({}),
          risk: 'dangerous',
          run: () => 1,
        }),
      ],
    });
    const allow = (_c: unknown, action: { name: string }) => action.name !== 'remove';
    const names = buildCatalog({ connectors: [demo], accounts: [], setup, allow }).tools.map((t) => t.name);
    expect(names).toContain('manyplug_list');
    expect(names).not.toContain('manyplug_remove');
  });

  it('keeps tool names valid for every AI client', () => {
    const long = defineConnector({
      id: 'a_very_long_service_id_x',
      name: 'Long',
      description: 'x',
      version: '1',
      actions: (action) => [
        action({
          name: 'an_extremely_long_action_name_for_tests',
          description: 'x',
          input: z.object({}),
          run: () => 'ok',
        }),
      ],
    });
    const catalog = buildCatalog({
      connectors: [long],
      accounts: [account({ name: 'account_name_that_is_long_too', connectorId: long.id })],
      mode: 'per_account',
    });
    for (const tool of catalog.tools) {
      expect(tool.name.length).toBeLessThanOrEqual(MAX_TOOL_NAME);
      expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    }
  });

  it('marks write actions as potentially destructive unless stated otherwise', () => {
    const svc = defineConnector({
      id: 'svc',
      name: 'Svc',
      description: 'x',
      version: '1',
      actions: (action) => [
        action({ name: 'send', description: 'Send', input: z.object({}), run: () => 'ok' }),
        action({
          name: 'read',
          description: 'Read',
          input: z.object({}),
          hints: { readOnly: true },
          run: () => 'ok',
        }),
      ],
    });
    const catalog = buildCatalog({
      connectors: [svc],
      accounts: [account({ name: 'a', connectorId: 'svc' })],
    });
    expect(catalog.tools.find((t) => t.name === 'svc_send')!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(catalog.tools.find((t) => t.name === 'svc_read')!.annotations.destructiveHint).toBe(false);
  });

  it('never lets a hint make a dangerous action look harmless, and says when it reaches outside', () => {
    const svc = defineConnector({
      id: 'svc',
      name: 'Svc',
      description: 'x',
      version: '1',
      actions: (action) => [
        action({
          name: 'wipe',
          description: 'Wipe',
          input: z.object({}),
          risk: 'dangerous',
          hints: { destructive: false, openWorld: false },
          run: () => 'ok',
        }),
        action({
          name: 'note',
          description: 'Note',
          input: z.object({}),
          risk: 'write',
          hints: { destructive: false },
          run: () => 'ok',
        }),
        action({ name: 'send', description: 'Send', input: z.object({}), risk: 'write', run: () => 'ok' }),
      ],
    });
    const catalog = buildCatalog({
      connectors: [svc],
      accounts: [account({ name: 'a', connectorId: 'svc' })],
    });
    const hints = (name: string) => catalog.tools.find((t) => t.name === name)!.annotations;
    expect(hints('svc_wipe')).toMatchObject({ destructiveHint: true, openWorldHint: false });
    expect(hints('svc_note')).toMatchObject({ destructiveHint: false, openWorldHint: true });
    // A declared write without hints is not assumed destructive (only an undeclared risk is).
    expect(hints('svc_send')).toMatchObject({ destructiveHint: false, openWorldHint: true });
  });

  it('offers "mine" in a team only when it picks some but not all accounts', () => {
    const svc = defineConnector({
      id: 'svc',
      name: 'Svc',
      description: 'x',
      version: '1',
      actions: (action) => [
        action({
          name: 'read',
          description: 'Read',
          input: z.object({}),
          hints: { readOnly: true },
          run: () => 1,
        }),
        action({ name: 'send', description: 'Send', input: z.object({}), risk: 'write', run: () => 1 }),
      ],
    });
    const accounts = ['me1', 'me2', 'ann'].map((name) => account({ name, connectorId: 'svc' }));
    const enums = (owners: Record<string, { kind: 'self' } | { kind: 'team' }>) => {
      const catalog = buildCatalog({
        connectors: [svc],
        accounts,
        team: { name: 'T', member: 'Me', owners },
      });
      const enumOf = (name: string) =>
        (
          catalog.tools.find((t) => t.name === name)!.inputSchema.properties as Record<
            string,
            { enum: string[] }
          >
        ).account!.enum;
      return {
        read: enumOf('svc_read'),
        send: enumOf('svc_send'),
        required: catalog.tools.find((t) => t.name === 'svc_send')!.inputSchema.required,
      };
    };
    const self = { kind: 'self' } as const;
    const team = { kind: 'team' } as const;
    // Two own accounts: "mine" reads both, but cannot pick one account to send from.
    expect(enums({ acc_me1: self, acc_me2: self, acc_ann: team })).toMatchObject({
      read: ['me1', 'me2', 'ann', 'all', 'mine'],
      send: ['me1', 'me2', 'ann'],
      required: ['account'],
    });
    // One own account: "mine" names it for sending too.
    expect(enums({ acc_me1: self, acc_me2: team, acc_ann: team })).toMatchObject({
      read: ['me1', 'me2', 'ann', 'all', 'mine'],
      send: ['me1', 'me2', 'ann', 'mine'],
    });
    // All or none of them own: "mine" would say nothing new.
    expect(enums({ acc_me1: self, acc_me2: self, acc_ann: self }).read).toEqual(['me1', 'me2', 'ann', 'all']);
    expect(enums({ acc_me1: team, acc_me2: team, acc_ann: team }).send).toEqual(['me1', 'me2', 'ann']);
  });

  it('lists account names as choices up to 40, and as free text beyond', () => {
    const svc = defineConnector({
      id: 'svc',
      name: 'Svc',
      description: 'x',
      version: '1',
      actions: (action) => [
        action({ name: 'send', description: 'Send', input: z.object({}), risk: 'write', run: () => 1 }),
      ],
    });
    const accountEnum = (count: number) => {
      const accounts = Array.from({ length: count }, (_, i) =>
        account({ name: `a${i}`, connectorId: 'svc' }),
      );
      const tool = buildCatalog({ connectors: [svc], accounts }).tools.find((t) => t.name === 'svc_send')!;
      return (tool.inputSchema.properties as Record<string, { enum?: string[] }>).account!.enum;
    };
    expect(accountEnum(40)).toHaveLength(40);
    expect(accountEnum(41)).toBeUndefined();
  });
});

describe('connector registry', () => {
  it('rejects invalid or reserved definitions', () => {
    const make = (id: string, input = z.object({})) =>
      defineConnector({
        id,
        name: 'X',
        description: 'x',
        version: '1',
        actions: (action) => [action({ name: 'do_it', description: 'x', input, run: () => 'ok' })],
      });
    expect(() => new ConnectorRegistry().register(make('Bad-Id'))).toThrow(/Invalid connector id/);
    expect(() => new ConnectorRegistry().register(make('manyplug'))).toThrow(/reserved/);
    expect(() => new ConnectorRegistry().register(make('ok', z.object({ account: z.string() })))).toThrow(
      /account/,
    );
    expect(() => new ConnectorRegistry().register(make('ok')).register(make('ok'))).toThrow(
      /already registered/,
    );
  });
});

describe('discovery listing order', () => {
  it('keeps a deterministic tools/list order however call counts change', () => {
    const accounts = [account({ name: 'work' }), account({ name: 'home' })];
    const build = (usage: Record<string, number>) =>
      buildCatalog({ connectors: [demo], accounts, listing: 'discovery', usage }).listed.map((t) => t.name);
    // The same tools are chosen whichever was used more: their order must not follow the counts.
    const echoFirst = build({ demo_echo: 9, demo_account_info: 1 });
    const infoFirst = build({ demo_echo: 1, demo_account_info: 9 });
    expect(infoFirst).toEqual(echoFirst);
    // Usage only decides membership: a used tool is in the list.
    expect(echoFirst).toEqual(expect.arrayContaining(['demo_echo', 'demo_account_info']));
  });
});
