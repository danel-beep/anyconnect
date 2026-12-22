import type { RiskLevel } from '../../connectors/sdk.js';
import type { Principal } from '../../core/principal.js';
import type { Db } from '../../db/client.js';
import { toolCalls } from '../../db/schema.js';
import type { Logger } from '../../logger.js';
import { scrubSecrets } from '../../ops/scrub.js';
import type { Middleware } from '../executor.js';
import { type ExecResult, resultText } from '../result.js';

/** Outcomes of a call the hub held back for the user (confirmation, undo window). */
const HELD_BACK = new Set(['awaiting_confirmation', 'scheduled']);

export interface AuditEntry {
  principal: Principal;
  toolName: string;
  connectorId: string | null;
  action: string;
  accountId: string | null;
  risk: RiskLevel | null;
  outcome?: string | undefined;
  result: ExecResult;
  durationMs: number;
}

/**
 * Writes one audit row. Arguments and results are never stored, only the error the AI was told,
 * cut short and with anything that looks like a token, password or address taken out.
 */
export async function recordToolCall(db: Db, logger: Logger, entry: AuditEntry): Promise<void> {
  // A held-back call's entry says only that it was held back: its decision and run are their own.
  const failed = entry.result.isError === true && !HELD_BACK.has(entry.outcome ?? '');
  try {
    await db.insert(toolCalls).values({
      workspaceId: entry.principal.workspaceId,
      accountId: entry.accountId,
      connectorId: entry.connectorId,
      action: entry.action,
      toolName: entry.toolName,
      principalType: entry.principal.kind,
      principalId: entry.principal.credentialId ?? null,
      userId: entry.principal.userId,
      clientId: entry.principal.clientId ?? null,
      aiSubject: entry.principal.aiSubject ?? null,
      status: failed ? 'error' : 'ok',
      outcome: entry.outcome ?? (failed ? (entry.result.error?.kind ?? 'error') : null),
      risk: entry.risk,
      errorMessage: failed ? scrubSecrets(resultText(entry.result), 1000) : null,
      durationMs: entry.durationMs,
    });
  } catch (error) {
    logger.warn({ err: error }, 'failed to record tool call');
  }
}

/**
 * Outermost stage: every unit is recorded once, including denials and deduplicated calls. A call
 * that only reports on an earlier held-back one (`audit.repeat`) adds nothing: that call has its
 * entry, and its decision or run gets its own.
 */
export function auditStage(deps: { db: Db; logger: Logger }): Middleware {
  return async (call, next) => {
    const result = await next();
    if (call.audit.repeat) return result;
    await recordToolCall(deps.db, deps.logger, {
      principal: call.principal,
      toolName: call.tool.name,
      connectorId: call.connector.id,
      action: call.action.name,
      accountId: call.account?.id ?? null,
      risk: call.risk,
      outcome: call.audit.outcome,
      result,
      durationMs: Date.now() - call.startedAt,
    });
    return result;
  };
}
