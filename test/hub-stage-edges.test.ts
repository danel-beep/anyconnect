import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { actionIdempotent, actionRisk, defineConnector } from '../src/connectors/sdk.js';
import type { Principal } from '../src/core/principal.js';
import { buildCatalog } from '../src/hub/catalog.js';
import { type CallContext, unitKey, unitLabel } from '../src/hub/executor.js';
import { MemoryIdempotencyStore } from '../src/hub/idempotency.js';
import type { QuotaGate } from '../src/hub/quota.js';
import { dataResult, type ExecResult, errorResult } from '../src/hub/result.js';
import { automationStage, outsideLimits } from '../src/hub/stages/automation.js';
import { confirmFloorStage } from '../src/hub/stages/confirm-floor.js';
import { exposureStage } from '../src/hub/stages/exposure.js';
import { idempotencyStage, stableStringify } from '../src/hub/stages/idempotency.js';
import { defaultStages } from '../src/hub/stages/index.js';
import { limitsStage } from '../src/hub/stages/limits.js';
import { meterStage } from '../src/hub/stages/meter.js';
import { quotaStage } from '../src/hub/stages/quota.js';
import { riskStage } from '../src/hub/stages/risk.js';
import type { UsageMeter } from '../src/hub/usage.js';
import { CircuitBreaker } from '../src/lib/circuit-breaker.js';
import { RateLimiter } from '../src/lib/rate-limit.js';
import { ServiceBackoff } from '../src/lib/service-backoff.js';

/**
 * Stage branches that executor.test.ts does not reach: the confirmation floor, risk checks that
 * fail, trigger scopes on workspace tools and accounts, retries cut short, metering failures.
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
      run: () => 'ok',
    }),
    action({
      name: 'post',
      description: 'Post',
      input: z.object({ to: z.string() }),
      risk: 'write',
      rateLimit: { requests: 1, perSeconds: 60 },
      run: () => 'ok',
    }),
    action({
      name: 'pay',
      description: 'Pay',
      input: z.object({}),
      risk: 'write',
      requiresConfirmation: true,
      run: () => 'ok',
    }),
    action({
      name: 'flaky_check',
      description: 'Risk check throws',
      input: z.object({}),
      risk: 'read',
      assessRisk: () => {
        throw new Error('lookup failed');
      },
      run: () => 'ok',
    }),
    action({
      name: 'publish',
      description: 'Publish',
      input: z.object({ text: z.string() }),
      risk: 'write',
      tags: ['publishes'],
      run: () => 'ok',
    }),
    action({
      name: 'wipe',
      description: 'Wipe',
      input: z.object({}),
      risk: 'dangerous',
      run: () => 'ok',
    }),
    action({
      name: 'lower_check',
      description: 'Risk check says the call is safer than declared',
      input: z.object({}),
      risk: 'write',
      assessRisk: () => ({ risk: 'read', reason: 'Only to yourself' }),
      run: () => 'ok',
    }),
    action({
      name: 'same_check',
      description: 'Risk check confirms the declared risk',
      input: z.object({}),
      risk: 'write',
      assessRisk: () => ({ risk: 'write', reason: 'New recipient' }),
      run: () => 'ok',
    }),
    action({
      name: 'raise_check',
      description: 'Risk check raises the risk',
      input: z.object({}),
      risk: 'read',
      assessRisk: () => ({ risk: 'dangerous', reason: 'Deletes everything' }),
      run: () => 'ok',
    }),
    action({
      name: 'confirm_check',
      description: 'Risk check asks to confirm without raising the risk',
      input: z.object({}),
      risk: 'write',
      assessRisk: () => ({ risk: 'read', reason: 'Large amount', confirm: true }),
      run: () => 'ok',
    }),
  ],
});

const principal: Principal = { kind: 'api_token', userId: 'u', workspaceId: 'w', scopes: [] };

function call(actionName: string, extra: Partial<CallContext> = {}): CallContext {
  const action = svc.actions.find((a) => a.name === actionName)!;
  const catalog = buildCatalog({ connectors: [svc], accounts: [] });
  const now = Date.now();
  return {
    principal,
    catalog,
    tool: { ...catalog.tools[0]!, name: `svc_${actionName}` },
    connector: svc,
    action,
    scope: 'account',
    account: { id: 'acc_1', name: 'main', label: 'Main', description: null, identity: null },
    accountRow: {} as never,
    input: {},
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

const ok = async (): Promise<ExecResult> => dataResult({ ok: true });

describe('unit keys and labels', () => {
  it('names an account or the workspace', () => {
    expect(unitKey(call('read'))).toBe('acc_1');
    expect(unitLabel(call('read'))).toBe('account "main"');
    const workspace = call('read', { scope: 'workspace', account: undefined });
    expect(unitKey(workspace)).toBe('workspace:w');
    expect(unitLabel(workspace)).toBe('this workspace');
  });
});

describe('confirmation floor (hub without the security layer)', () => {
  it('refuses actions that always need confirmation, and calls the risk check flagged', async () => {
    const next = vi.fn(ok);
    const pay = call('pay');
    const refused = await confirmFloorStage(pay, next);
    expect(refused).toMatchObject({ isError: true, error: { kind: 'permission' } });
    expect(pay.audit.outcome).toBe('declined');
    const flagged = call('post', { mustConfirm: true });
    expect((await confirmFloorStage(flagged, next)).isError).toBe(true);
    expect(next).not.toHaveBeenCalled();
  });

  it('lets pre-approved and ordinary calls through', async () => {
    const next = vi.fn(ok);
    expect((await confirmFloorStage(call('pay', { preApproved: true }), next)).isError).toBeFalsy();
    expect((await confirmFloorStage(call('post'), next)).isError).toBeFalsy();
    expect(next).toHaveBeenCalledTimes(2);
  });
});

describe('risk stage edges', () => {
  it('treats a failing risk check as dangerous', async () => {
    const unit = call('flaky_check');
    await riskStage(unit, ok);
    expect(unit.risk).toBe('dangerous');
    expect(unit.audit.riskReason).toBe('The risk check of this action failed');
  });

  it('asks for confirmation when the check says so, without lowering the risk', async () => {
    const unit = call('confirm_check');
    await riskStage(unit, ok);
    expect(unit).toMatchObject({ risk: 'write', mustConfirm: true, locals: { riskReason: 'Large amount' } });
  });

  it('raises the risk, keeps the reason of a check that agrees, and never lowers it', async () => {
    const raised = call('raise_check');
    await riskStage(raised, ok);
    expect(raised).toMatchObject({ risk: 'dangerous', audit: { riskReason: 'Deletes everything' } });
    expect(raised.mustConfirm).toBeUndefined();

    const same = call('same_check');
    await riskStage(same, ok);
    expect(same).toMatchObject({ risk: 'write', locals: { riskReason: 'New recipient' } });
    expect(same.mustConfirm).toBeUndefined();

    const lower = call('lower_check');
    await riskStage(lower, ok);
    expect(lower.risk).toBe('write');
    expect(lower.audit.riskReason).toBeUndefined();
    expect(lower.locals.riskReason).toBeUndefined();
  });
});

describe('automation stage edges', () => {
  type Scope = Omit<NonNullable<Principal['automation']>, 'triggerId' | 'eventId'>;
  const automation = (scope?: Scope): Principal => ({
    ...principal,
    kind: 'automation',
    ...(scope ? { automation: { triggerId: 'trg_1', eventId: 'tev_1', ...scope } } : {}),
  });

  it('keeps triggers away from the hub settings and from a missing scope', async () => {
    const next = vi.fn(ok);
    const setup = call('read', {
      scope: 'workspace',
      account: undefined,
      principal: automation({ tools: ['svc_read'], confirmRisky: true }),
    });
    expect(await automationStage(setup, next)).toMatchObject({ isError: true });
    expect(setup.audit.outcome).toBe('denied');
    expect((await automationStage(call('read', { principal: automation() }), next)).isError).toBe(true);
    const none = await automationStage(
      call('read', { principal: automation({ tools: [], confirmRisky: true }) }),
      next,
    );
    expect(none.content[0]).toMatchObject({ text: expect.stringContaining('It may use: no tools.') });
    expect(next).not.toHaveBeenCalled();
  });

  it('marks a rule that acts without asking as approved', async () => {
    const unit = call('post', { principal: automation({ tools: ['svc_post'], confirmRisky: false }) });
    await automationStage(unit, ok);
    expect(unit.ruleApproved).toBe(true);
    expect(unit.mustConfirm).toBeUndefined();
  });

  it('refuses argument values outside the rule, and only for the tool the rule limits', async () => {
    const principal = automation({
      tools: ['svc_post', 'svc_read'],
      confirmRisky: false,
      allow: { svc_post: { to: ['alice'] } },
    });
    const next = vi.fn(ok);
    const outside = call('post', { principal, input: { to: 'mallory' } });
    const refused = await automationStage(outside, next);
    expect(refused).toMatchObject({ isError: true, error: { kind: 'permission' } });
    expect(refused.content[0]).toMatchObject({ text: 'The trigger may use svc_post only with to: alice.' });
    expect(outside.audit.outcome).toBe('denied');
    expect(next).not.toHaveBeenCalled();

    expect(
      (await automationStage(call('post', { principal, input: { to: 'alice' } }), next)).isError,
    ).toBeFalsy();
    expect((await automationStage(call('read', { principal }), next)).isError).toBeFalsy();
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('holds only dangerous calls for the user while the rule asks first', async () => {
    const principal = automation({ tools: ['svc_post', 'svc_wipe'], confirmRisky: true });
    const write = call('post', { principal });
    await automationStage(write, ok);
    expect(write.mustConfirm).toBeUndefined();
    expect(write.ruleApproved).toBeUndefined();
    const wipe = call('wipe', { principal });
    await automationStage(wipe, ok);
    expect(wipe.mustConfirm).toBe(true);
    expect(wipe.ruleApproved).toBeUndefined();
  });

  it('refuses a tool outside the rule, naming the ones it may use', async () => {
    const next = vi.fn(ok);
    const unit = call('wipe', {
      principal: automation({ tools: ['svc_read', 'svc_post'], confirmRisky: true }),
    });
    const refused = await automationStage(unit, next);
    expect(refused).toMatchObject({ isError: true, error: { kind: 'permission' } });
    expect(refused.content[0]).toMatchObject({
      text: 'The trigger may not use svc_wipe. It may use: svc_read, svc_post.',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('passes calls that are not a trigger’s untouched', async () => {
    const unit = call('wipe');
    await automationStage(unit, ok);
    expect(unit).toMatchObject({ risk: 'dangerous', audit: {} });
    expect(unit.ruleApproved).toBeUndefined();
    expect(unit.mustConfirm).toBeUndefined();
  });

  it('limits arguments and accounts, refusing values it cannot read', () => {
    const unit = call('post');
    expect(outsideLimits(undefined, unit)).toBeUndefined();
    expect(outsideLimits({ account: ['svc:main'] }, unit)).toBeUndefined();
    expect(outsideLimits({ account: ['other'] }, unit)).toEqual({ argument: 'account', allowed: ['other'] });
    expect(outsideLimits({ account: ['main'] }, { ...unit, account: undefined })).toBeDefined();
    expect(outsideLimits({ to: ['a'] }, { ...unit, input: { to: { nested: 'a' } } })).toBeDefined();
    expect(outsideLimits({ to: ['a'] }, { ...unit, input: { to: null } })).toBeDefined();
    expect(outsideLimits({ to: ['1', '2'] }, { ...unit, input: { to: [1, '2'] } })).toBeUndefined();
  });
});

describe('idempotency stage edges', () => {
  it('is off with a zero window', async () => {
    const next = vi.fn(ok);
    const stage = idempotencyStage({ store: new MemoryIdempotencyStore(), windowMs: 0 });
    await stage(call('post', { input: { to: 'a' } }), next);
    await stage(call('post', { input: { to: 'a' } }), next);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('frees the key when the call throws, so a retry runs', async () => {
    const stage = idempotencyStage({ store: new MemoryIdempotencyStore(), windowMs: 60_000 });
    await expect(
      stage(call('post', { input: { to: 'a' } }), async () => {
        throw new Error('crash');
      }),
    ).rejects.toThrow('crash');
    const next = vi.fn(ok);
    await stage(call('post', { input: { to: 'a' } }), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it('passes a failed concurrent twin’s error through as is', async () => {
    const stage = idempotencyStage({ store: new MemoryIdempotencyStore(), windowMs: 60_000 });
    let fail!: (r: ExecResult) => void;
    const first = stage(call('post', { input: { to: 'b' } }), () => new Promise((r) => (fail = r)));
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'));
    const second = stage(call('post', { input: { to: 'b' } }), ok);
    await new Promise((r) => setImmediate(r));
    fail(errorResult('Service down', 'upstream'));
    expect((await first).isError).toBe(true);
    const twin = await second;
    expect(twin.isError).toBe(true);
    expect(JSON.stringify(twin.content)).not.toContain('Not repeated');
  });

  it('serializes values stably', () => {
    expect(stableStringify({ b: 1, a: [undefined, { d: undefined, c: 2 }] })).toBe(
      '{"a":[null,{"c":2}],"b":1}',
    );
    expect(stableStringify(undefined)).toBe('null');
  });
});

describe('limits stage edges', () => {
  it('applies the action’s own limit and reports it with a retry time', async () => {
    const stage = limitsStage({ rateLimiter: new RateLimiter(), maxWaitMs: 10 });
    expect((await stage(call('post'), ok)).isError).toBeFalsy();
    const unit = call('post');
    const denied = await stage(unit, ok);
    expect(denied).toMatchObject({ isError: true, error: { kind: 'rate_limited', retryAfterSeconds: 60 } });
    expect(unit.audit.outcome).toBe('rate_limited');
  });

  it('does not wait past the call’s deadline', async () => {
    const limiter = new RateLimiter();
    const stage = limitsStage({ rateLimiter: limiter, maxWaitMs: 120_000 });
    await stage(call('post'), ok);
    const started = Date.now();
    const denied = await stage(call('post', { deadline: Date.now() + 50 }), ok);
    expect(denied.isError).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('counts limits per account and per action, not across them', async () => {
    const stage = limitsStage({ rateLimiter: new RateLimiter(), maxWaitMs: 0 });
    const other = { id: 'acc_2', name: 'work', label: 'Work', description: null, identity: null };
    expect((await stage(call('post'), ok)).isError).toBeFalsy();
    expect((await stage(call('post', { account: other }), ok)).isError).toBeFalsy();
    expect((await stage(call('post'), ok)).isError).toBe(true);

    const limited = { ...svc, rateLimit: { requests: 1, perSeconds: 60 } };
    const svcStage = limitsStage({ rateLimiter: new RateLimiter(), maxWaitMs: 0 });
    const first = call('read', { connector: limited });
    expect((await svcStage(first, ok)).isError).toBeFalsy();
    expect((await svcStage(call('read', { connector: limited, account: other }), ok)).isError).toBeFalsy();
    const again = await svcStage(call('post', { connector: limited }), ok);
    expect(again).toMatchObject({ isError: true, error: { kind: 'rate_limited' } });
    expect(again.content[0]).toMatchObject({
      text: 'Too many calls to Svc for account "main" (limit 1 per 60 s). Retry after 60 s.',
    });
  });

  it('never retries a write, and backs off before retrying a read', async () => {
    const stage = limitsStage({ rateLimiter: new RateLimiter(), maxWaitMs: 1_000, backoffMs: 40 });
    const down = vi.fn(async () => errorResult('Down', 'upstream'));
    await stage(call('pay'), down);
    expect(down).toHaveBeenCalledOnce();

    const permanent = vi.fn(async () => errorResult('No', 'permission'));
    await stage(call('read'), permanent);
    expect(permanent).toHaveBeenCalledOnce();

    const times: number[] = [];
    const flaky = vi.fn(async () => {
      times.push(Date.now());
      return errorResult('Down', 'upstream');
    });
    const unit = call('read');
    await stage(unit, flaky);
    expect(flaky).toHaveBeenCalledTimes(3);
    expect(unit.audit.retries).toBe(2);
    // 40 ms, then 80 ms: exponential, not shrinking.
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(75);
  });

  it('asks a service that said "slow down" again once, after the time it named', async () => {
    const stage = limitsStage({ rateLimiter: new RateLimiter(), maxWaitMs: 2_000, backoffMs: 1 });
    const slow = vi.fn(async () => errorResult('Slow down', 'rate_limited', 1));
    const started = Date.now();
    await stage(call('read'), slow);
    expect(slow).toHaveBeenCalledTimes(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(990);
    const vague = vi.fn(async () => errorResult('Slow down', 'rate_limited'));
    await stage(call('read'), vague);
    expect(vague).toHaveBeenCalledOnce();
  });

  it('stops retrying when the provider asks to wait too long or the call is cancelled', async () => {
    const stage = limitsStage({ rateLimiter: new RateLimiter(), maxWaitMs: 1_000, backoffMs: 1 });
    const slow = vi.fn(async () => errorResult('Slow down', 'rate_limited', 30));
    await stage(call('read'), slow);
    expect(slow).toHaveBeenCalledOnce();

    const controller = new AbortController();
    const flaky = vi.fn(async () => {
      controller.abort();
      return errorResult('Down', 'upstream');
    });
    await stage(call('read', { signal: controller.signal }), flaky);
    expect(flaky).toHaveBeenCalledOnce();

    const recovering = vi
      .fn<() => Promise<ExecResult>>()
      .mockResolvedValueOnce(errorResult('Down', 'upstream'))
      .mockResolvedValueOnce(dataResult('fine'));
    const unit = call('read');
    expect((await stage(unit, recovering)).isError).toBeFalsy();
    expect(unit.audit.retries).toBe(1);
  });
});

describe('quota stage', () => {
  const gate = (decision: Awaited<ReturnType<QuotaGate['checkAction']>>) => {
    const checkAction = vi.fn(async () => decision);
    return { gate: { checkAction } as QuotaGate, checkAction };
  };

  it('refuses a unit over the plan before it reaches the service', async () => {
    const { gate: g, checkAction } = gate({ allowed: false, message: 'Monthly limit reached' } as never);
    const next = vi.fn(ok);
    const unit = call('post', { input: { to: 'x' } });
    const refused = await quotaStage(g)(unit, next);
    expect(refused).toMatchObject({ isError: true, error: { kind: 'hub' } });
    expect(refused.content[0]).toMatchObject({ text: 'Monthly limit reached' });
    expect(unit.audit.outcome).toBe('quota_exceeded');
    expect(next).not.toHaveBeenCalled();
    expect(checkAction).toHaveBeenCalledWith(principal, { connectorId: 'svc', action: 'post' });
  });

  it('always runs the hub’s own setup tools', async () => {
    const { gate: g, checkAction } = gate({ allowed: false, message: 'Monthly limit reached' } as never);
    const result = await quotaStage(g)(call('read', { scope: 'workspace', account: undefined }), ok);
    expect(result.isError).toBeFalsy();
    expect(checkAction).not.toHaveBeenCalled();
  });

  it('adds the near-limit notice to a success, not to an error', async () => {
    const { gate: g } = gate({ allowed: true, notice: '90% of this month’s actions used' } as never);
    const success = await quotaStage(g)(call('read'), ok);
    expect(success.notices).toEqual(['90% of this month’s actions used']);
    const failure = await quotaStage(g)(call('read'), async () => errorResult('Down', 'upstream'));
    expect(failure.notices).toBeUndefined();
    const { gate: quiet } = gate({ allowed: true } as never);
    expect((await quotaStage(quiet)(call('read'), ok)).notices).toBeUndefined();
  });
});

describe('exposure stage', () => {
  const logger = { warn: vi.fn() } as never;
  const failingDb = {
    select: () => {
      throw new Error('database down');
    },
  } as never;
  const stage = (db = failingDb) => exposureStage({ db, logger, openWorld: async () => true });
  const person = (extra: Partial<Principal> = {}): Principal => ({
    ...principal,
    credentialId: 'tok_1',
    ...extra,
  });

  it('looks only at publishing calls that are not already dangerous', async () => {
    const plain = call('post', { principal: person() });
    await stage()(plain, ok);
    expect(plain.risk).toBe('write');
    const wipe = call('wipe', { principal: person() });
    await stage()(wipe, ok);
    expect(wipe.audit.riskReason).toBeUndefined();
  });

  it('asks before publishing when recent reads cannot be checked', async () => {
    const unit = call('publish', { principal: person() });
    await stage()(unit, ok);
    expect(unit.risk).toBe('dangerous');
    expect(unit.audit.riskReason).toBe(
      'Publishes outside the account right after reading third-party content',
    );
  });

  it('treats a trigger’s publishing as exposed without a lookup', async () => {
    const unit = call('publish', { principal: person({ kind: 'automation' }) });
    await stage()(unit, ok);
    expect(unit.risk).toBe('dangerous');
    expect(unit.locals.riskReason).toBe(
      'Publishes outside the account right after reading the message that started the automation',
    );
  });

  it('has nothing to look up for a caller without a credential', async () => {
    const unit = call('publish', { principal: person({ credentialId: undefined }) });
    await stage()(unit, ok);
    expect(unit.risk).toBe('write');
  });
});

describe('meter stage edges', () => {
  const meter = (record: UsageMeter['record']) => ({ record }) as unknown as UsageMeter;
  const logger = { warn: vi.fn() } as never;

  it('charges the payer, skips free, setup and refused units, and survives a failing meter', async () => {
    const recorded: unknown[] = [];
    const stage = meterStage({
      meter: meter(async (e) => void recorded.push(e)),
      logger,
      payer: async () => 'payer_ws',
    });
    const invoked = call('read');
    await stage(invoked, async () => {
      invoked.invoked = true;
      return errorResult('x', 'upstream');
    });
    expect(recorded).toEqual([
      expect.objectContaining({ payerId: 'payer_ws', failed: true, action: 'read' }),
    ]);
    const free = call('read', { free: true });
    await stage(free, async () => {
      free.invoked = true;
      return dataResult(1);
    });
    await stage(call('read'), ok);
    // The hub's own setup tools are free: managing the hub is not an action.
    const setup = call('read', { scope: 'workspace', account: undefined });
    await stage(setup, async () => {
      setup.invoked = true;
      return dataResult(1);
    });
    expect(recorded).toHaveLength(1);

    const warn = vi.fn();
    const broken = meterStage({
      meter: meter(async () => {
        throw new Error('db down');
      }),
      logger: { warn } as never,
    });
    const unit = call('read');
    const result = await broken(unit, async () => {
      unit.invoked = true;
      return dataResult(1);
    });
    expect(result.isError).toBeFalsy();
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('defaultStages', () => {
  const base = {
    db: {} as never,
    logger: { warn: vi.fn() } as never,
    rateLimiter: new RateLimiter(),
    idempotency: new MemoryIdempotencyStore(),
    idempotencyWindowMs: 1000,
    maxResultTokens: 1000,
  };

  it('fills only the slots whose dependencies are given', () => {
    expect(Object.keys(defaultStages(base)).sort()).toEqual(
      ['audit', 'automation', 'confirm', 'idempotency', 'limits', 'risk', 'shape'].sort(),
    );
    const full = defaultStages({
      ...base,
      meter: { record: async () => {} } as unknown as UsageMeter,
      quota: { checkAction: async () => ({ allowed: true }) as never, payerOf: async () => 'p' },
      circuitBreaker: new CircuitBreaker(),
      serviceBackoff: new ServiceBackoff(),
      openWorld: async () => false,
      setIdentity: async () => {},
    });
    expect(Object.keys(full)).toEqual(
      expect.arrayContaining(['meter', 'quota', 'exposure', 'circuit', 'backoff', 'identity']),
    );
  });

  it('meters against the quota’s payer', async () => {
    const recorded: Array<{ payerId: string }> = [];
    const stages = defaultStages({
      ...base,
      meter: { record: async (e: { payerId: string }) => void recorded.push(e) } as unknown as UsageMeter,
      quota: { checkAction: async () => ({ allowed: true }) as never, payerOf: async () => 'team_payer' },
    });
    const unit = call('read');
    await stages.meter!(unit, async () => {
      unit.invoked = true;
      return dataResult(1);
    });
    expect(recorded[0]!.payerId).toBe('team_payer');
  });
});
