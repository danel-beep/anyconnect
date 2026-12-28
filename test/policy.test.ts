import { describe, expect, it } from 'vitest';
import {
  applyRuleChange,
  evaluatePolicy,
  loosenings,
  type PolicyRule,
  type PolicyState,
} from '../src/security/policy.js';

let seq = 0;
function rule(partial: Partial<PolicyRule>): PolicyRule {
  seq++;
  return {
    id: `rul_${seq}`,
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

const gmailWork = { connectorId: 'gmail', accountId: 'acc_work' };
const gmailHome = { connectorId: 'gmail', accountId: 'acc_home' };
const telegram = { connectorId: 'telegram', accountId: 'acc_tg' };
const chatgpt = { aiClientId: 'app_chatgpt' };
const claude = { aiClientId: 'app_claude' };

describe('access policy', () => {
  it('defaults to full access with confirmation of dangerous actions only', () => {
    expect(evaluatePolicy([], chatgpt, gmailWork, 'read')).toMatchObject({ allowed: true, confirm: false });
    expect(evaluatePolicy([], chatgpt, gmailWork, 'write')).toMatchObject({ allowed: true, confirm: false });
    expect(evaluatePolicy([], chatgpt, gmailWork, 'dangerous')).toMatchObject({
      allowed: true,
      confirm: true,
    });
  });

  it('honours workspace defaults', () => {
    const settings = { defaultAccess: 'read' as const, defaultConfirm: 'never' as const };
    expect(evaluatePolicy([], chatgpt, gmailWork, 'read', settings).allowed).toBe(true);
    expect(evaluatePolicy([], chatgpt, gmailWork, 'write', settings)).toMatchObject({
      allowed: false,
      reason: 'access',
    });
  });

  it('"ChatGPT only reads work mail" leaves other clients and accounts alone', () => {
    const rules = [rule({ aiClientId: 'app_chatgpt', accountId: 'acc_work', access: 'read' })];
    expect(evaluatePolicy(rules, chatgpt, gmailWork, 'read').allowed).toBe(true);
    expect(evaluatePolicy(rules, chatgpt, gmailWork, 'write').allowed).toBe(false);
    expect(evaluatePolicy(rules, chatgpt, gmailHome, 'write').allowed).toBe(true);
    expect(evaluatePolicy(rules, claude, gmailWork, 'write').allowed).toBe(true);
  });

  it('prefers the more specific scope over the more specific subject', () => {
    const rules = [
      rule({ aiClientId: 'app_chatgpt', access: 'none' }),
      rule({ accountId: 'acc_tg', access: 'read' }),
    ];
    // The account rule (scope) beats the client-wide rule.
    expect(evaluatePolicy(rules, chatgpt, telegram, 'read').allowed).toBe(true);
    expect(evaluatePolicy(rules, chatgpt, gmailWork, 'read').allowed).toBe(false);
    expect(evaluatePolicy(rules, claude, gmailWork, 'dangerous').allowed).toBe(true);
  });

  it('resolves each field independently and breaks ties restrictively', () => {
    const rules = [
      rule({ connectorId: 'gmail', confirm: 'write' }),
      rule({ connectorId: 'gmail', confirm: 'never' }),
      rule({ aiClientId: 'app_chatgpt', connectorId: 'gmail', access: 'write' }),
    ];
    const decision = evaluatePolicy(rules, chatgpt, gmailWork, 'write');
    expect(decision).toMatchObject({ allowed: true, confirm: true });
    expect(decision.ruleIds).toHaveLength(2);
    expect(evaluatePolicy(rules, chatgpt, gmailWork, 'dangerous').allowed).toBe(false);
  });

  it('"always" asks even before reading', () => {
    const rules = [rule({ accountId: 'acc_home', confirm: 'always' })];
    expect(evaluatePolicy(rules, claude, gmailHome, 'read').confirm).toBe(true);
    expect(evaluatePolicy(rules, claude, gmailWork, 'read').confirm).toBe(false);
  });

  it('applies the undo window to changing actions only', () => {
    const rules = [rule({ connectorId: 'gmail', undoWindowSeconds: 30 })];
    expect(evaluatePolicy(rules, claude, gmailWork, 'write').undoWindowSeconds).toBe(30);
    expect(evaluatePolicy(rules, claude, gmailWork, 'read').undoWindowSeconds).toBe(0);
    expect(
      evaluatePolicy(rules, claude, telegram, 'write', { undoWindowSeconds: 10 }).undoWindowSeconds,
    ).toBe(10);
  });

  it('limits a persona to its accounts and its access cap', () => {
    const persona = { id: 'prs_work', accountIds: ['acc_work', 'acc_tg'], maxAccess: 'write' as const };
    const rules = [rule({ personaId: 'prs_work', accountId: 'acc_tg', access: 'read' })];
    expect(evaluatePolicy(rules, { ...claude, persona }, gmailHome, 'read')).toMatchObject({
      allowed: false,
      reason: 'persona',
    });
    expect(evaluatePolicy(rules, { ...claude, persona }, gmailWork, 'write').allowed).toBe(true);
    expect(evaluatePolicy(rules, { ...claude, persona }, gmailWork, 'dangerous').allowed).toBe(false);
    expect(evaluatePolicy(rules, { ...claude, persona }, telegram, 'write').allowed).toBe(false);
    // The same rule does not apply outside the persona.
    expect(evaluatePolicy(rules, claude, telegram, 'write').allowed).toBe(true);
  });

  it('lets the rule naming more of the caller win within one scope', () => {
    const persona = { id: 'prs_work', accountIds: ['acc_work'], maxAccess: 'full' as const };
    const rules = [
      rule({ accountId: 'acc_work', access: 'none' }),
      rule({ aiClientId: 'app_chatgpt', accountId: 'acc_work', access: 'write' }),
      rule({ aiClientId: 'app_chatgpt', personaId: 'prs_work', accountId: 'acc_work', access: 'read' }),
    ];
    // Account + app beats account alone; account + app + persona beats account + app.
    expect(evaluatePolicy(rules, chatgpt, gmailWork, 'write').access).toBe('write');
    expect(evaluatePolicy(rules, { ...chatgpt, persona }, gmailWork, 'write').access).toBe('read');
    expect(evaluatePolicy(rules, claude, gmailWork, 'read')).toMatchObject({
      allowed: false,
      reason: 'access',
    });
  });

  it('takes each field from the most specific rule that sets it', () => {
    // The account rule sets only confirmation: access still comes from the wider rule.
    const rules = [rule({ access: 'read' }), rule({ accountId: 'acc_work', confirm: 'always' })];
    expect(evaluatePolicy(rules, claude, gmailWork, 'read')).toMatchObject({
      access: 'read',
      confirm: true,
      allowed: true,
    });
    expect(evaluatePolicy(rules, claude, gmailWork, 'write').allowed).toBe(false);
  });

  it('breaks ties toward less access, more asking and a longer undo window, keeping the first of equals', () => {
    const [full, read] = [
      rule({ connectorId: 'gmail', access: 'full' }),
      rule({ connectorId: 'gmail', access: 'read' }),
    ];
    const [never, always] = [
      rule({ connectorId: 'gmail', confirm: 'never' }),
      rule({ connectorId: 'gmail', confirm: 'always' }),
    ];
    const [short, long] = [
      rule({ connectorId: 'gmail', undoWindowSeconds: 5 }),
      rule({ connectorId: 'gmail', undoWindowSeconds: 60 }),
    ];
    const decision = evaluatePolicy([full, read, never, always, short, long], claude, gmailWork, 'read');
    expect(decision).toMatchObject({ access: 'read', confirm: true });
    expect(decision.ruleIds).toEqual([read.id, always.id, long.id]);
    expect(evaluatePolicy([long, short], claude, gmailWork, 'write').undoWindowSeconds).toBe(60);
    const twin = rule({ connectorId: 'gmail', access: 'read' });
    expect(evaluatePolicy([read, twin], claude, gmailWork, 'read').ruleIds).toEqual([read.id]);
  });

  it('keeps a persona away from the hub’s setup tools', () => {
    const persona = { id: 'prs_work', accountIds: ['acc_work'], maxAccess: 'full' as const };
    expect(
      evaluatePolicy([], { ...claude, persona }, { connectorId: 'manyplug', accountId: null }, 'read'),
    ).toMatchObject({ allowed: false, reason: 'persona', ruleIds: [] });
    expect(evaluatePolicy([], claude, { connectorId: 'manyplug', accountId: null }, 'read').allowed).toBe(
      true,
    );
  });

  it('never needs confirmation for something that is not allowed', () => {
    const rules = [rule({ access: 'read', confirm: 'always' })];
    expect(evaluatePolicy(rules, claude, gmailWork, 'write')).toMatchObject({
      allowed: false,
      confirm: false,
    });
  });
});

describe('rule changes and what they loosen', () => {
  const universe = {
    aiClientIds: ['app_chatgpt', 'app_claude'],
    personas: [],
    targets: [gmailWork, gmailHome, { connectorId: 'manyplug', accountId: null }],
  };
  const empty: PolicyState = { rules: [], settings: {} };

  it('edits only the rule at the place of the change and drops it once nothing is set', () => {
    const set = applyRuleChange(empty, {
      kind: 'rule',
      aiClientId: null,
      accountId: 'acc_work',
      confirm: 'write',
    });
    expect(set.rules).toEqual([
      expect.objectContaining({ accountId: 'acc_work', confirm: 'write', access: null }),
    ]);
    // undefined keeps a value, null clears it
    const both = applyRuleChange(set, {
      kind: 'rule',
      aiClientId: null,
      accountId: 'acc_work',
      access: 'read',
    });
    expect(both.rules).toEqual([expect.objectContaining({ access: 'read', confirm: 'write' })]);
    const cleared = applyRuleChange(both, {
      kind: 'rule',
      aiClientId: null,
      accountId: 'acc_work',
      access: null,
      confirm: null,
    });
    expect(cleared.rules).toEqual([]);
    const defaults = applyRuleChange(empty, { kind: 'defaults', confirm: 'never', undoWindowSeconds: 30 });
    expect(defaults.settings).toEqual({ defaultConfirm: 'never', undoWindowSeconds: 30 });
  });

  it('never touches rules at another place: other app, account, persona or service', () => {
    const others = [
      rule({ aiClientId: 'app_chatgpt', access: 'read' }),
      rule({ accountId: 'acc_work', access: 'read' }),
      rule({ aiClientId: 'app_claude', accountId: 'acc_work', access: 'read' }),
      rule({ aiClientId: 'app_chatgpt', accountId: 'acc_work', personaId: 'prs_1', access: 'read' }),
      rule({ aiClientId: 'app_chatgpt', accountId: 'acc_work', connectorId: 'gmail', access: 'read' }),
    ];
    const state: PolicyState = { rules: others, settings: { undoWindowSeconds: 9 } };
    const after = applyRuleChange(state, {
      kind: 'rule',
      aiClientId: 'app_chatgpt',
      accountId: 'acc_work',
      access: 'none',
    });
    expect(after.rules.slice(0, others.length)).toEqual(others);
    expect(after.rules.at(-1)).toEqual({
      id: 'new',
      aiClientId: 'app_chatgpt',
      personaId: null,
      connectorId: null,
      accountId: 'acc_work',
      access: 'none',
      confirm: null,
      undoWindowSeconds: null,
    });
    expect(after.settings).toBe(state.settings);
    // Editing it again keeps its id and its other values.
    const saved = { ...after.rules.at(-1)!, id: 'rul_saved', undoWindowSeconds: 30 };
    const again = applyRuleChange(
      { rules: [...others, saved], settings: {} },
      {
        kind: 'rule',
        aiClientId: 'app_chatgpt',
        accountId: 'acc_work',
        confirm: 'always',
      },
    );
    expect(again.rules.at(-1)).toMatchObject({
      id: 'rul_saved',
      access: 'none',
      confirm: 'always',
      undoWindowSeconds: 30,
    });
    // A rule that still has an undo window is kept when access and confirmation are cleared.
    const kept = applyRuleChange(
      { rules: [saved], settings: {} },
      {
        kind: 'rule',
        aiClientId: 'app_chatgpt',
        accountId: 'acc_work',
        access: null,
      },
    );
    expect(kept.rules).toEqual([{ ...saved, access: null }]);
  });

  it('changes only the defaults named, and keeps the others', () => {
    const state: PolicyState = {
      rules: [],
      settings: { defaultAccess: 'read', defaultConfirm: 'write', undoWindowSeconds: 9, confirmIn: 'chat' },
    };
    expect(applyRuleChange(state, { kind: 'defaults', access: 'full' }).settings).toEqual({
      ...state.settings,
      defaultAccess: 'full',
    });
    expect(applyRuleChange(state, { kind: 'defaults', confirmIn: 'link' }).settings).toEqual({
      ...state.settings,
      confirmIn: 'link',
    });
    expect(state.settings.defaultAccess).toBe('read');
  });

  it('does not call a lost access or a page link for an action that never asked a loosening', () => {
    // Access goes away while the undo window shrinks: nothing is looser.
    const before: PolicyState = { rules: [], settings: { undoWindowSeconds: 30 } };
    const after: PolicyState = { rules: [], settings: { defaultAccess: 'none', undoWindowSeconds: 0 } };
    expect(loosenings(before, after, universe)).toEqual([]);
    // Asking moves to the chat while a rule stops asking first: that is "confirm", not "confirm_in".
    const asks: PolicyState = { rules: [], settings: { defaultConfirm: 'write' } };
    const chat: PolicyState = { rules: [], settings: { defaultConfirm: 'dangerous', confirmIn: 'chat' } };
    const kinds = loosenings(asks, chat, universe).map((l) => `${l.risk}:${l.change}`);
    expect(new Set(kinds)).toEqual(new Set(['write:confirm', 'dangerous:confirm_in']));
  });

  it('finds nothing to confirm when a change only tightens', () => {
    const asks = applyRuleChange(empty, {
      kind: 'rule',
      aiClientId: null,
      accountId: 'acc_work',
      confirm: 'write',
    });
    expect(loosenings(empty, asks, universe)).toEqual([]);
    const readOnly = applyRuleChange(empty, { kind: 'defaults', access: 'read', undoWindowSeconds: 10 });
    expect(loosenings(empty, readOnly, universe)).toEqual([]);
  });

  it('reports fewer confirmations, more access and a shorter undo window', () => {
    const never = applyRuleChange(empty, {
      kind: 'rule',
      aiClientId: 'app_claude',
      accountId: 'acc_work',
      confirm: 'never',
    });
    const found = loosenings(empty, never, universe);
    expect(found).toEqual([
      expect.objectContaining({
        aiClientId: 'app_claude',
        target: gmailWork,
        risk: 'dangerous',
        change: 'confirm',
      }),
    ]);

    const readOnly: PolicyState = { rules: [], settings: { defaultAccess: 'read', undoWindowSeconds: 30 } };
    const full = applyRuleChange(readOnly, { kind: 'defaults', access: 'full', undoWindowSeconds: 0 });
    const kinds = new Set(loosenings(readOnly, full, universe).map((l) => l.change));
    expect(kinds).toEqual(new Set(['access']));
    const delayed: PolicyState = { rules: [], settings: { undoWindowSeconds: 30 } };
    const shorter = applyRuleChange(delayed, { kind: 'defaults', undoWindowSeconds: 5 });
    expect(new Set(loosenings(delayed, shorter, universe).map((l) => l.change))).toEqual(new Set(['undo']));
  });

  it('counts confirming in the chat instead of on a page as a loosening, and back as tightening', () => {
    const inChat = applyRuleChange(empty, { kind: 'defaults', confirmIn: 'chat' });
    expect(evaluatePolicy(inChat.rules, claude, gmailWork, 'dangerous', inChat.settings)).toMatchObject({
      confirm: true,
      confirmIn: 'chat',
    });
    const kinds = new Set(loosenings(empty, inChat, universe).map((l) => l.change));
    expect(kinds).toEqual(new Set(['confirm_in']));
    expect(
      loosenings(inChat, applyRuleChange(inChat, { kind: 'defaults', confirmIn: 'link' }), universe),
    ).toEqual([]);
    // Nothing asks first: where it would ask does not matter.
    const never: PolicyState = { rules: [], settings: { defaultConfirm: 'never' } };
    expect(
      loosenings(never, applyRuleChange(never, { kind: 'defaults', confirmIn: 'chat' }), universe),
    ).toEqual([]);
  });

  it('sees a loosening that only shows for a persona once a stricter rule goes away', () => {
    // Default asks before everything; a persona rule says never; an account rule says always.
    const persona = { id: 'per_work', accountIds: ['acc_work'], maxAccess: 'full' as const };
    const before: PolicyState = {
      rules: [
        rule({ personaId: 'per_work', confirm: 'never' }),
        rule({ accountId: 'acc_work', confirm: 'always' }),
      ],
      settings: { defaultConfirm: 'always' },
    };
    const after = applyRuleChange(before, {
      kind: 'rule',
      aiClientId: null,
      accountId: 'acc_work',
      confirm: null,
    });
    expect(loosenings(before, after, { ...universe, personas: [] })).toEqual([]);
    expect(loosenings(before, after, { ...universe, personas: [persona] })).toContainEqual(
      expect.objectContaining({ personaId: 'per_work', target: gmailWork, change: 'confirm' }),
    );
  });
});
