import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { actionIdempotent, actionRisk, defineConnector } from '../src/connectors/sdk.js';
import type { Principal } from '../src/core/principal.js';
import { buildCatalog } from '../src/hub/catalog.js';
import type { CallContext } from '../src/hub/executor.js';
import { dataResult, type ExecResult, resultText } from '../src/hub/result.js';
import { MacKeys, SecretBox } from '../src/lib/crypto.js';
import {
  argumentsHash,
  type PendingCallInput,
  type PendingCallRow,
  PendingCallService,
} from '../src/security/pending-calls.js';
import type { PolicyRule } from '../src/security/policy.js';
import { CallerPolicy, type PolicyService } from '../src/security/policy-service.js';
import { approvalsStage, confirmStage, policyStage } from '../src/security/stages.js';

/**
 * The security stages on their own, with the pending-call store in memory: what a mistake in one
 * condition would let through. The hub-wide behaviour (Telegram, the web page, the runner) is in
 * security.e2e.test.ts and confirm-outcomes.e2e.test.ts.
 */

const svc = defineConnector({
  id: 'svc',
  name: 'Svc',
  description: 'Test service',
  version: '1',
  actions: (action) => [
    action({
      name: 'read',
      description: 'Read',
      input: z.object({}),
      hints: { readOnly: true },
      run: () => 1,
    }),
    action({
      name: 'send',
      description: 'Send',
      input: z.object({ to: z.string() }),
      risk: 'write',
      run: () => 1,
    }),
    action({
      name: 'share',
      description: 'Share',
      input: z.object({}),
      risk: 'write',
      requiresConfirmation: true,
      run: () => 1,
    }),
    action({
      name: 'reply',
      description: 'Reply in a conversation',
      input: z.object({ chat: z.string() }),
      risk: 'write',
      approvalScope: (input) => String(input.chat),
      run: () => 1,
    }),
  ],
});

const owner: Principal = {
  kind: 'oauth',
  userId: 'usr_1',
  workspaceId: 'wsp_1',
  scopes: [],
  credentialId: 'grt_1',
};

function rule(partial: Partial<PolicyRule>): PolicyRule {
  return {
    id: 'rul_1',
    aiClientId: null,
    personaId: null,
    connectorId: null,
    accountId: null,
    access: null,
    confirm: null,
    undoWindowSeconds: null,
    ...partial,
  };
}

function policies(rules: PolicyRule[] = [], settings = {}): PolicyService {
  return { forPrincipal: async () => new CallerPolicy(rules, {}, settings) } as unknown as PolicyService;
}

function call(actionName: string, extra: Partial<CallContext> = {}): CallContext {
  const action = svc.actions.find((a) => a.name === actionName)!;
  const catalog = buildCatalog({ connectors: [svc], accounts: [] });
  const now = Date.now();
  return {
    principal: owner,
    catalog,
    tool: { ...catalog.tools[0]!, name: `svc_${actionName}` },
    connector: svc,
    action,
    scope: 'account',
    account: { id: 'acc_1', name: 'main', label: 'Main', description: null, identity: null },
    accountRow: {} as never,
    input: actionName === 'send' ? { to: 'ann' } : actionName === 'reply' ? { chat: 'c1' } : {},
    options: {},
    risk: actionRisk(action),
    meta: { idempotent: actionIdempotent(action), capabilities: [] },
    context: async () => ({}) as never,
    signal: new AbortController().signal,
    deadline: now + 30_000,
    startedAt: now,
    audit: {},
    locals: {},
    ...extra,
  };
}

/** The pending-call store in memory: enough of `PendingCallService` for the confirm stage. */
function memoryPending() {
  const rows = new Map<string, PendingCallRow & { owner: string; stored?: unknown; consumed?: boolean }>();
  const key = (p: Principal) => `${p.workspaceId}|${p.credentialId ?? p.userId}`;
  const hashOf = (input: Pick<PendingCallInput, 'toolName' | 'accountId' | 'args'>) =>
    JSON.stringify([input.toolName, input.accountId, input.args]);
  let seq = 0;
  const create = (input: PendingCallInput, status: string) => {
    const row = {
      id: `pc_${++seq}`,
      status,
      channels: input.channels,
      argsHash: hashOf(input),
      owner: key(input.principal),
      reason: input.reason ?? null,
      undoWindowSeconds: input.undoWindowSeconds,
      executeAt: status === 'scheduled' ? new Date(Date.now() + input.undoWindowSeconds * 1000) : null,
      input,
    } as unknown as PendingCallRow & { owner: string };
    rows.set(row.id, row);
    return row;
  };
  const final = new Set(['succeeded', 'failed', 'denied', 'cancelled', 'expired']);
  const service = {
    hashOf,
    belongsTo: (row: { owner: string }, p: Principal) => row.owner === key(p),
    requestConfirmation: vi.fn(async (input: PendingCallInput) => create(input, 'awaiting_confirmation')),
    schedule: vi.fn(async (input: PendingCallInput) => create(input, 'scheduled')),
    get: async (id: string) => rows.get(id),
    findRepeat: async (
      p: Principal,
      toolName: string,
      accountId: string | null,
      args: Record<string, unknown>,
    ) =>
      [...rows.values()].find(
        (r) => !r.consumed && r.owner === key(p) && r.argsHash === hashOf({ toolName, accountId, args }),
      ),
    decide: vi.fn(async (id: string, approve: boolean) => {
      const row = rows.get(id)!;
      row.status = approve ? (row.undoWindowSeconds > 0 ? 'scheduled' : 'running') : 'denied';
      return row;
    }),
    approveAndClaim: vi.fn(async (id: string) => {
      const row = rows.get(id)!;
      if (row.status !== 'awaiting_confirmation') return undefined;
      row.status = 'running';
      return row;
    }),
    complete: async (id: string, stored: unknown) => {
      const row = rows.get(id)!;
      row.status = 'succeeded';
      row.stored = stored;
      return row;
    },
    consume: async (id: string) => {
      rows.get(id)!.consumed = true;
    },
    isFinal: (row: PendingCallRow) => final.has(row.status),
    waitForOutcome: async (id: string) => rows.get(id),
    result: (row: { stored?: unknown }) => row.stored,
  };
  return { service, rows };
}

function setup(options: { rules?: PolicyRule[]; settings?: object; approvals?: object } = {}) {
  const pending = memoryPending();
  const center = {
    notify: vi.fn(async () => {}),
    channelsFor: vi.fn(async () => ['web']),
    chatQuestion: async () => ({ message: 'Allow?', allow: 'Allow' }),
    ownerLocale: async () => 'en',
    describe: async () => ({ action: 'Send', service: 'Svc', account: 'main' }),
    confirmUrl: (id: string) => `https://hub.test/confirm/${id}`,
  };
  const stateKey = new MacKeys([Buffer.alloc(32, 9)]);
  const stage = confirmStage({
    policies: policies(options.rules, options.settings),
    pending: pending.service as never,
    center: center as never,
    stateKey,
    waitMs: 0,
    ...(options.approvals ? { approvals: options.approvals as never } : {}),
  });
  return { stage, pending, center, stateKey };
}

const ran = async (): Promise<ExecResult> => dataResult({ sent: true });
const ask = { canAsk: true, answers: {} };
const askRules = [rule({ confirm: 'write' })];

describe('policy stage', () => {
  it('refuses what the rules do not allow, before anything runs', async () => {
    const next = vi.fn(ran);
    const stage = policyStage(policies([rule({ access: 'read' })]));
    const unit = call('send');
    const refused = await stage(unit, next);
    expect(refused).toMatchObject({ isError: true, error: { kind: 'permission' } });
    expect(resultText(refused)).toBe(
      'The user’s access rules do not allow this action on Svc account "main" for this app. Do not retry; tell the user if they asked for it.'.replace(
        '’',
        "'",
      ),
    );
    expect(unit.audit).toMatchObject({ outcome: 'denied', policyRules: ['rul_1'] });
    expect(next).not.toHaveBeenCalled();
    expect((await stage(call('read'), next)).isError).toBeFalsy();
  });

  it('names reading when even reading is not allowed, and the hub settings for setup tools', async () => {
    const stage = policyStage(policies([rule({ access: 'none' })]));
    expect(resultText(await stage(call('read'), ran))).toContain(
      'do not allow reading on Svc account "main"',
    );
    const setupCall = call('send', { scope: 'workspace', account: undefined });
    expect(resultText(await stage(setupCall, ran))).toContain('this action on the hub settings');
  });

  it('loads the caller’s rules once for all units of one request', async () => {
    const forPrincipal = vi.fn(async () => new CallerPolicy([], {}, {}));
    const stage = policyStage({ forPrincipal } as unknown as PolicyService);
    await stage(call('read'), ran);
    await stage(call('send'), ran);
    expect(forPrincipal).toHaveBeenCalledOnce();
  });
});

describe('confirm stage', () => {
  it('checks access again: a risk raised after the policy stage can take the call out of reach', async () => {
    const { stage } = setup({ rules: [rule({ access: 'write' })] });
    const next = vi.fn(ran);
    const refused = await stage(call('send', { risk: 'dangerous' }), next);
    expect(refused).toMatchObject({ isError: true, error: { kind: 'permission' } });
    expect(next).not.toHaveBeenCalled();
  });

  it('runs at once what needs neither a confirmation nor an undo window', async () => {
    const { stage, pending } = setup();
    expect(await stage(call('send'), ran)).toMatchObject({ data: { sent: true } });
    expect(pending.rows.size).toBe(0);
  });

  it('runs only on an explicit yes from the chat form', async () => {
    for (const [answer, runs] of [
      [{ action: 'accept', content: { approve: true } }, true],
      [{ action: 'accept', content: { approve: false } }, false],
      [{ action: 'accept', content: { approve: 'true' } }, false],
      [{ action: 'accept' }, false],
      [{ action: 'decline', content: { approve: true } }, false],
      [{ action: 'cancel', content: { approve: true } }, false],
      [undefined, false],
    ] as const) {
      const { stage, pending } = setup({ rules: askRules });
      const first = await stage(call('send', { interaction: ask }), ran);
      const state = first.question!.state!;
      expect(first.question!.schema).toMatchObject({
        properties: { approve: { type: 'boolean', default: false } },
        required: ['approve'],
      });
      const next = vi.fn(ran);
      const answers = answer ? { manyplug_confirm: answer } : {};
      const result = await stage(call('send', { interaction: { canAsk: true, answers, state } }), next);
      expect(next).toHaveBeenCalledTimes(runs ? 1 : 0);
      if (!runs) {
        expect(resultText(result)).toBe('The user declined this action, so nothing was done.');
        expect(pending.service.decide).toHaveBeenCalledWith('pc_1', false, 'elicitation');
      }
    }
  });

  it('ignores a forged, cut or borrowed answer state', async () => {
    const { stage, stateKey } = setup({ rules: askRules });
    const first = await stage(call('send', { interaction: ask }), ran);
    const [id, mac] = first.question!.state!.split('.') as [string, string];
    const yes = { manyplug_confirm: { action: 'accept', content: { approve: true } } };
    const someoneElse = stateKey.sign(`${id}|wsp_2|grt_9`);
    for (const state of [`${id}.${mac.slice(1)}x`, id, `.${mac}`, `${id}.${someoneElse}`]) {
      const next = vi.fn(ran);
      // Without a valid state the call is only a repeat: the same question again, nothing runs.
      const result = await stage(call('send', { interaction: { canAsk: true, answers: yes, state } }), next);
      expect(next).not.toHaveBeenCalled();
      expect(result.question).toBeDefined();
    }
    // Another caller replaying a valid state gets nothing either.
    const other = { ...owner, credentialId: 'grt_other' };
    const replay = await stage(
      call('send', { principal: other, interaction: { canAsk: true, answers: yes, state: `${id}.${mac}` } }),
      ran,
    );
    expect(replay.isError || replay.question).toBeTruthy();
  });

  it('refuses an answer given for other arguments', async () => {
    const { stage } = setup({ rules: askRules });
    const first = await stage(call('send', { interaction: ask }), ran);
    const yes = { manyplug_confirm: { action: 'accept', content: { approve: true } } };
    const next = vi.fn(ran);
    const result = await stage(
      call('send', {
        input: { to: 'mallory' },
        interaction: { canAsk: true, answers: yes, state: first.question!.state! },
      }),
      next,
    );
    expect(resultText(result)).toBe('The confirmation does not match this call; call the tool again.');
    expect(next).not.toHaveBeenCalled();
  });

  it('never lets a standing approval or the rule of a trigger skip what always needs the user', async () => {
    const use = vi.fn(async () => ({ id: 'apv_1' }));
    const next = vi.fn(ran);
    for (const unit of [
      call('share'),
      call('send', { mustConfirm: true }),
      call('share', { ruleApproved: true }),
    ]) {
      const { stage, pending } = setup({ approvals: { use } });
      await stage(unit, next);
      expect(pending.service.requestConfirmation).toHaveBeenCalledOnce();
    }
    expect(next).not.toHaveBeenCalled();
    expect(use).not.toHaveBeenCalled();
  });

  it('lets a standing approval stand in for the rules’ question, on its account and scope', async () => {
    const use = vi.fn(async () => ({ id: 'apv_1' }));
    const { stage } = setup({ rules: askRules, approvals: { use } });
    const unit = call('reply');
    expect(await stage(unit, ran)).toMatchObject({ data: { sent: true } });
    expect(unit.audit.approval).toBe('apv_1');
    expect(use).toHaveBeenCalledWith(owner, {
      connectorId: 'svc',
      accountId: 'acc_1',
      actions: ['reply'],
      scope: 'c1',
    });
    // No approval found: the rules ask as usual.
    const none = setup({ rules: askRules, approvals: { use: async () => undefined } });
    const next = vi.fn(ran);
    await none.stage(call('reply'), next);
    expect(next).not.toHaveBeenCalled();
    // An action without a scope is never covered by one.
    const unscoped = setup({ rules: askRules, approvals: { use } });
    use.mockClear();
    await unscoped.stage(call('send'), next);
    expect(use).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('spends a standing approval only on a call that would otherwise ask, and never on the floor', async () => {
    const use = vi.fn(async () => ({ id: 'apv_1' }));
    const next = vi.fn(ran);
    // The rules do not ask: nothing to stand in for.
    await setup({ approvals: { use } }).stage(call('reply'), next);
    expect(next).toHaveBeenCalledOnce();
    // The risk check says this call must be confirmed: an approval does not cover it.
    const floor = setup({ rules: askRules, approvals: { use } });
    await floor.stage(call('reply', { mustConfirm: true }), next);
    expect(next).toHaveBeenCalledOnce();
    expect(use).not.toHaveBeenCalled();
    // The hub’s setup tools have no account to approve a series on.
    const setupCall = call('reply', { scope: 'workspace', account: undefined });
    await setup({ rules: askRules, approvals: { use } }).stage(setupCall, next);
    expect(use).not.toHaveBeenCalled();
  });

  it('lets a trigger the user approved act without the rules’ question, but not without the floor', async () => {
    const { stage } = setup({ rules: askRules });
    expect(await stage(call('send', { ruleApproved: true }), ran)).toMatchObject({ data: { sent: true } });
  });

  it('asks in the chat only for what the rules guard, and never a trigger or a shared connection', async () => {
    const settings = { confirmIn: 'chat' };
    const chatAsked = async (extra: Partial<CallContext>, name = 'send') => {
      const { stage, pending } = setup({ rules: askRules, settings });
      await stage(call(name, extra), ran);
      const input = pending.service.requestConfirmation.mock.calls[0]?.[0] as PendingCallInput | undefined;
      return input?.channels;
    };
    expect(await chatAsked({})).toEqual(['chat']);
    expect(await chatAsked({}, 'share')).toEqual(['web']);
    expect(await chatAsked({ principal: { ...owner, shared: true } })).toEqual(['web']);
    expect(await chatAsked({ principal: { ...owner, kind: 'automation' } })).toEqual(['web']);
  });

  it('runs a chat-confirmed call when the AI repeats it, and only then', async () => {
    const { stage } = setup({ rules: askRules, settings: { confirmIn: 'chat' } });
    const next = vi.fn(ran);
    const first = await stage(call('send'), next);
    expect(first.structuredContent).toMatchObject({ confirmation: { confirm_in: 'chat', next: 'ask_user' } });
    expect(next).not.toHaveBeenCalled();
    expect(await stage(call('send'), next)).toMatchObject({ data: { sent: true } });
    expect(next).toHaveBeenCalledOnce();
  });

  it('does not run a chat-confirmed call repeated by a caller who may not confirm in the chat', async () => {
    const { stage } = setup({ rules: askRules, settings: { confirmIn: 'chat' } });
    const next = vi.fn(ran);
    await stage(call('send'), next);
    await stage(call('send', { principal: { ...owner, kind: 'automation' } }), next);
    await stage(call('send', { principal: { ...owner, shared: true } }), next);
    expect(next).not.toHaveBeenCalled();
  });

  it('asks the chat form again only for a call that was asked there', async () => {
    const { stage } = setup({ rules: askRules });
    await stage(call('send'), ran);
    // Held for the web page: a client that can ask now still gets the link, not a form.
    const again = await stage(call('send', { interaction: ask }), ran);
    expect(again.question).toBeUndefined();
    expect(again.structuredContent).toMatchObject({ confirmation: { confirm_in: 'link' } });
    const viaForm = setup({ rules: askRules });
    await viaForm.stage(call('send', { interaction: ask }), ran);
    const unit = call('send', { interaction: ask });
    expect((await viaForm.stage(unit, ran)).question).toBeDefined();
    expect(unit.audit.repeat).toBe(true);
    // The shared connection is never asked through the form.
    const shared = await viaForm.stage(
      call('send', { interaction: ask, principal: { ...owner, shared: true } }),
      ran,
    );
    expect(shared.question).toBeUndefined();
  });

  it('does not run a call held for the web page when the AI repeats it', async () => {
    const { stage } = setup({ rules: askRules });
    const next = vi.fn(ran);
    const first = await stage(call('send'), next);
    expect(first.structuredContent).toMatchObject({ confirmation: { confirm_in: 'link' } });
    const again = await stage(call('send'), next);
    expect(again.structuredContent).toMatchObject({ confirmation: { status: 'awaiting_confirmation' } });
    expect(next).not.toHaveBeenCalled();
  });

  it('holds a change for its undo window and never delays a read', async () => {
    const { stage, pending } = setup({ settings: { undoWindowSeconds: 30 } });
    const next = vi.fn(ran);
    const held = await stage(call('send'), next);
    expect(resultText(held)).toMatch(
      /^Approved\. The action will run in (29|30) s unless the user cancels it/,
    );
    expect(pending.service.schedule).toHaveBeenCalledWith(expect.objectContaining({ undoWindowSeconds: 30 }));
    expect(next).not.toHaveBeenCalled();
    expect(await stage(call('read'), next)).toMatchObject({ data: { sent: true } });
  });

  it('keeps the risk check’s reason with the held call', async () => {
    const { stage, pending } = setup({ rules: askRules });
    await stage(call('send', { locals: { riskReason: 'New recipient' } }), ran);
    expect(pending.service.requestConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'New recipient' }),
    );
  });
});

describe('approvals stage', () => {
  const grants = defineConnector({
    ...svc,
    actions: (action) => [
      action({
        name: 'start',
        description: 'Start a conversation',
        input: z.object({ chat: z.string() }),
        risk: 'write',
        grants: (input) => ({ actions: ['start'], scope: String(input.chat), minutes: 60, maxUses: 5 }),
        run: () => 1,
      }),
    ],
  });

  it('never starts a standing approval through a team’s shared connection', async () => {
    const grant = vi.fn();
    const stage = approvalsStage({ grant, revoke: vi.fn() } as never);
    const unit = call('send', {
      connector: grants,
      action: grants.actions[0]!,
      input: { chat: 'c1' },
      principal: { ...owner, shared: true },
    });
    const next = vi.fn(ran);
    expect(await stage(unit, next)).toMatchObject({ isError: true, error: { kind: 'permission' } });
    expect(next).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
  });

  it('records the approval only after the call really ran', async () => {
    const grant = vi.fn(async () => ({ id: 'apv_1' }));
    const stage = approvalsStage({ grant, revoke: vi.fn() } as never);
    const unit = () => call('send', { connector: grants, action: grants.actions[0]!, input: { chat: 'c1' } });
    await stage(unit(), ran);
    expect(grant).not.toHaveBeenCalled();
    const invoked = unit();
    await stage(invoked, async () => {
      invoked.invoked = true;
      return ran();
    });
    expect(grant).toHaveBeenCalledWith(
      owner,
      { connectorId: 'svc', accountId: 'acc_1', grantedBy: 'svc_send' },
      { actions: ['start'], scope: 'c1', minutes: 60, maxUses: 5 },
    );
    expect(invoked.audit.approval).toBe('apv_1');
  });
});

describe('whose a held-back call is', () => {
  const service = new PendingCallService({} as never, new SecretBox(undefined), {
    confirmationTtlMs: 60_000,
  });
  const row = (principal: Partial<Principal>, workspaceId = 'wsp_1') =>
    ({
      workspaceId,
      principal: { kind: 'oauth', userId: 'usr_1', scopes: [], ...principal },
    }) as PendingCallRow;
  const me: Principal = { ...owner, aiClientId: 'app_claude' };

  it('belongs only to the same person, through the same AI app', () => {
    const mine = row({ aiClientId: 'app_claude', credentialId: 'grt_old' });
    // Another grant of the same app (reconnected) still sees it; the person’s browser too.
    expect(service.belongsTo(mine, me)).toBe(true);
    expect(service.belongsTo(mine, { ...me, kind: 'session', aiClientId: undefined })).toBe(true);
    expect(service.belongsTo(mine, { ...me, aiClientId: 'app_chatgpt' })).toBe(false);
    expect(service.belongsTo(mine, { ...me, aiClientId: undefined })).toBe(false);
    expect(service.belongsTo(row({ credentialId: 'grt_1' }), me)).toBe(false);
    // Another person in the same workspace (a team), or the same ids in another workspace: never.
    expect(service.belongsTo(mine, { ...me, userId: 'usr_2' })).toBe(false);
    expect(service.belongsTo(mine, { ...me, kind: 'session', userId: 'usr_2' })).toBe(false);
    expect(service.belongsTo(row({ aiClientId: 'app_claude' }, 'wsp_2'), me)).toBe(false);
    expect(service.belongsTo(row({ aiClientId: 'app_claude' }, 'wsp_2'), { ...me, kind: 'session' })).toBe(
      false,
    );
  });

  it('without an AI app, belongs to the same token only', () => {
    const token: Principal = { ...owner, kind: 'api_token', credentialId: 'tok_1' };
    expect(service.belongsTo(row({ kind: 'api_token', credentialId: 'tok_1' }), token)).toBe(true);
    expect(service.belongsTo(row({ kind: 'api_token', credentialId: 'tok_2' }), token)).toBe(false);
  });
});

describe('arguments of a held-back call', () => {
  it('match whatever the key order, and only the same tool, account and values', () => {
    const hash = argumentsHash('svc_send', 'acc_1', { to: 'ann', opts: { a: 1, b: [{ y: 2, x: 1 }] } });
    expect(argumentsHash('svc_send', 'acc_1', { opts: { b: [{ x: 1, y: 2 }], a: 1 }, to: 'ann' })).toBe(hash);
    expect(argumentsHash('svc_send', 'acc_1', { to: 'ann', opts: { a: 1, b: [{ y: 2, x: 2 }] } })).not.toBe(
      hash,
    );
    expect(
      argumentsHash('svc_send', 'acc_1', { to: 'ann', opts: { a: 1, b: [{ y: 2 }, { x: 1 }] } }),
    ).not.toBe(hash);
    expect(argumentsHash('svc_send', 'acc_2', { to: 'ann', opts: { a: 1, b: [{ y: 2, x: 1 }] } })).not.toBe(
      hash,
    );
    expect(argumentsHash('svc_post', 'acc_1', { to: 'ann', opts: { a: 1, b: [{ y: 2, x: 1 }] } })).not.toBe(
      hash,
    );
    expect(argumentsHash('t', null, null)).not.toBe(argumentsHash('t', null, {}));
  });
});
