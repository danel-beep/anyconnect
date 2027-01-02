import type { RiskLevel } from '../../connectors/sdk.js';
import { type KillSwitch, switchMessage } from '../../ops/switches.js';
import type { Middleware } from '../executor.js';
import { errorResult } from '../result.js';

/** The part of `KillSwitches` the stage needs. */
export interface SwitchBoard {
  blocking(unit: { connectorId: string; action: string; risk: RiskLevel }): Promise<KillSwitch | undefined>;
}

/**
 * Emergency switches (`src/ops/switches.ts`): a service, an action or every service that an admin
 * turned off (or made read-only) is refused here, right after `audit` so the refusal is logged and
 * before `meter` so it is not counted. It uses the declared risk (read-only lets `read` through).
 * The hub's own setup tools (workspace scope) always run.
 */
export function switchStage(board: SwitchBoard): Middleware {
  return async (call, next) => {
    if (call.scope !== 'account') return next();
    const blocked = await board.blocking({
      connectorId: call.connector.id,
      action: call.action.name,
      risk: call.risk,
    });
    if (!blocked) return next();
    call.audit.outcome = 'switched_off';
    return errorResult(switchMessage(blocked, call.connector.name, call.action.name), 'hub');
  };
}
