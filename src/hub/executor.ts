import type {
  AccountContext,
  ActionDefinition,
  CapabilityBinding,
  ConnectorDefinition,
  RiskLevel,
  UndoSpec,
} from '../connectors/sdk.js';
import type { AccountRow } from '../core/accounts.js';
import type { Principal } from '../core/principal.js';
import type { Catalog, CatalogAccount, CatalogTool } from './catalog.js';
import type { ExecResult } from './result.js';

/**
 * The single call executor. Every call to a connector action — direct, part of an `account: "all"`
 * fan-out, a unified capability tool or a `call_tools` batch — runs as one *unit* (one action on one
 * account) through the same ordered chain of stages:
 *
 *   audit → switch → meter → quota → policy → risk → exposure → automation → confirm → approvals → limits → circuit →
 *   backoff → identity → idempotency → untrusted → shape → invoke
 *
 * Each stage is a middleware `(call, next) => result`: it may inspect the call, short-circuit with
 * its own result (a policy denial), call `next()` more than once (a retry) or post-process the
 * result (shaping). A new rule is one more middleware; the hub and connectors do not change.
 */
export const STAGE_ORDER = [
  /** Records every unit in `tool_calls`, including denials (outermost, so it sees everything). */
  'audit',
  /** Emergency switches: a service or action an admin turned off (or read-only) for everyone. */
  'switch',
  /** Counts executed calls per workspace, AI account and action (plans and limits build on it). */
  'meter',
  /** Plan limits (actions per month); refused units never reach the service (billing layer). */
  'quota',
  /** Who may do what: client × account × risk (implemented in the security layer). */
  'policy',
  /** Lets the action raise the risk of this particular call (`assessRisk`), e.g. a new recipient. */
  'risk',
  /** Publishing right after reading third-party content from another account is asked about. */
  'exposure',
  /** A trigger acting on its own: only the tools its rule allows, risky ones held for the user. */
  'automation',
  /** Asks the user before risky actions (MCP elicitation, Telegram…; security layer). */
  'confirm',
  /** Records standing approvals an approved call grants, e.g. "carry on this conversation" (security layer). */
  'approvals',
  /** Per-account rate limits and safe retries of transient failures. */
  'limits',
  /** Fails fast while a service keeps failing for an account (circuit breaker). */
  'circuit',
  /** Waits out a service's "slow down" (429 + Retry-After) instead of calling it again meanwhile. */
  'backoff',
  /** Fills in a missing account identity (mailbox address) after a successful call. */
  'identity',
  /** Suppresses accidental duplicates of non-idempotent writes. */
  'idempotency',
  /** Marks third-party content (emails, messages) as data, not instructions (security layer). */
  'untrusted',
  /** Field selection, compaction and the result size budget. */
  'shape',
] as const;

export type StageName = (typeof STAGE_ORDER)[number];

/** Answers the client gave to hub questions (MCP multi round-trip elicitation), mapped by the transport. */
export interface Interaction {
  answers: Record<string, unknown>;
  state?: string;
  /** Whether the client can be asked a question during this call. */
  canAsk: boolean;
}

/** Free-form audit details stages add while the call runs; the audit stage stores them. */
export interface AuditRecord {
  /** Why the result is what it is when it is not a plain success or failure: `denied`, `deduplicated`… */
  outcome?: string;
  /** Short, argument-free note. */
  note?: string;
  /**
   * Not a new entry: the call only told the AI where an earlier, already recorded call stands
   * (still waiting, declined, or its stored result). Each action is logged once.
   */
  repeat?: boolean;
  [key: string]: unknown;
}

export interface CallMeta {
  idempotent: boolean;
  undo?: UndoSpec;
  capabilities: CapabilityBinding[];
}

/** Everything known about one unit of work. Stages may add to `audit` and read the rest. */
export interface CallContext {
  principal: Principal;
  catalog: Catalog;
  /** The tool the AI called (for a unified tool, the capability tool, not the connector action). */
  tool: CatalogTool;
  connector: ConnectorDefinition;
  action: ActionDefinition;
  /**
   * What the unit acts on: one account of a service, or the workspace itself (the hub's own setup
   * tools, connector `manyplug`). Workspace units have no `account` / `accountRow`.
   */
  scope: 'account' | 'workspace';
  account?: CatalogAccount;
  accountRow?: AccountRow;
  /** The action input, already validated by the action's schema. */
  input: Record<string, unknown>;
  /** Hub-level options taken from reserved arguments. */
  options: { fields?: string[] };
  /** Declared risk, possibly raised by the `risk` stage; `confirm` and `audit` use the final value. */
  risk: RiskLevel;
  /** Set by the `risk` stage: this call needs the user's confirmation whatever the rules say. */
  mustConfirm?: boolean;
  meta: CallMeta;
  /**
   * The context the action runs with: for an account, the connector context (credentials decrypted
   * on first use, then cached); for the workspace, the hub's setup context.
   */
  context(): Promise<AccountContext<unknown, unknown>>;
  /** Aborted on client cancellation or when the deadline passes. */
  signal: AbortSignal;
  /** Epoch ms after which the unit must not start new work (timeout budget shared by retries). */
  deadline: number;
  startedAt: number;
  audit: AuditRecord;
  /** Per-call scratch space for stages to hand data to later stages (e.g. policy → confirm). */
  locals: Record<string, unknown>;
  /** Set by the executor once the call reaches the service (after every stage let it through). */
  invoked?: boolean;
  /** Set by the executor when the action said this call is not usage (`countsAsUsage`). */
  free?: boolean;
  interaction?: Interaction;
  /** Already approved by the user (e.g. a stored call approved in Telegram): `confirm` lets it pass. */
  preApproved?: boolean;
  /**
   * Set by the `automation` stage: the user approved, ahead of time, a trigger that acts without
   * asking. `confirm` then skips the access rules' "ask first", never the floor (`mustConfirm`,
   * `requiresConfirmation`) and never an undo window.
   */
  ruleApproved?: boolean;
  /** Set when the unit is part of a bigger call (fan-out over accounts, capability tool, batch). */
  group?: { kind: 'fanout' | 'capability' | 'batch'; id: string };
}

/** Key for per-target state (rate limits, duplicate protection): the account, or the workspace. */
export function unitKey(call: CallContext): string {
  return call.account ? call.account.id : `workspace:${call.principal.workspaceId}`;
}

/** How the target is named in messages to the AI. */
export function unitLabel(call: CallContext): string {
  return call.account ? `account "${call.account.name}"` : 'this workspace';
}

export type Next = () => Promise<ExecResult>;
export type Middleware = (call: CallContext, next: Next) => Promise<ExecResult>;
export type Invoke = (call: CallContext) => Promise<ExecResult>;
export type StageMap = Partial<Record<StageName, Middleware>>;

export const passThrough: Middleware = (_call, next) => next();

export interface ExecuteOptions {
  /** Stages to bypass for this call, e.g. `['confirm']` for a call the user already approved. */
  skip?: readonly StageName[];
}

export class Executor {
  private readonly chain: Array<{ name: StageName; run: Middleware }>;

  constructor(
    stages: StageMap,
    private readonly invoke: Invoke,
  ) {
    this.chain = STAGE_ORDER.map((name) => ({ name, run: stages[name] ?? passThrough }));
  }

  execute(call: CallContext, options: ExecuteOptions = {}): Promise<ExecResult> {
    const skip = new Set(options.skip ?? []);
    const stages = this.chain.filter((stage) => !skip.has(stage.name));
    const dispatch = (index: number): Promise<ExecResult> => {
      const stage = stages[index];
      if (!stage) {
        call.invoked = true;
        return this.invoke(call);
      }
      // A stage may call next() more than once (a retry); each call re-runs the inner stages.
      return stage.run(call, () => dispatch(index + 1));
    };
    return dispatch(0);
  }
}
