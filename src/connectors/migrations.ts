import type { ConnectorDefinition, ConnectorMigration, StoredAccount } from './sdk.js';

/**
 * Bringing what the hub keeps for a service up to date after the service's connector changed (see
 * `ConnectorDefinition.migrations` and docs/CONNECTORS.md, «Версии схемы»): accounts are upgraded
 * when they are read, saved action names and arguments when they are used. Pure functions: the
 * hub decides where the results are stored.
 */

type Migrations = Pick<ConnectorDefinition, 'migrations'>;

/** The service's current schema version: one more than its number of steps. */
export function schemaVersion(connector: Migrations): number {
  return (connector.migrations?.length ?? 0) + 1;
}

/** The steps after `version` (an account saved before versioning counts as version 1). */
function stepsAfter(connector: Migrations, version: number | null | undefined): ConnectorMigration[] {
  return (connector.migrations ?? []).slice(Math.max((version ?? 1) - 1, 0));
}

export type AccountUpgrade =
  | { ok: true; stored: StoredAccount; version: number }
  /** The account cannot be carried over: the user has to sign in again (`reason` says why). */
  | { ok: false; reason: string };

/**
 * An account saved at `version` (null: before versioning) in the service's current shape.
 * `grantedScopes`: the scopes of its OAuth sign-in, undefined when it has none.
 */
export function upgradeAccount(
  connector: Migrations & Pick<ConnectorDefinition, 'name'>,
  version: number | null | undefined,
  stored: StoredAccount,
  grantedScopes?: readonly string[],
): AccountUpgrade {
  let current = stored;
  for (const step of stepsAfter(connector, version)) {
    if (step.account) {
      const next = step.account(current);
      if ('reconnect' in next) return { ok: false, reason: next.reconnect };
      current = next;
    }
    const missing = grantedScopes ? (step.addedScopes ?? []).filter((s) => !grantedScopes.includes(s)) : [];
    if (missing.length) {
      return {
        ok: false,
        reason: `${connector.name} needs a new permission (${missing.join(', ')}): sign the account in again to grant it`,
      };
    }
  }
  return { ok: true, stored: current, version: schemaVersion(connector) };
}

/** What became of an action name saved at any time: its current name, or undefined when it was removed. */
export function currentActionName(connector: Migrations, name: string): string | undefined {
  let current = name;
  for (const step of connector.migrations ?? []) {
    if (step.removedActions?.includes(current)) return undefined;
    current = step.renamedActions?.[current] ?? current;
  }
  return current;
}

/** Every name an action had: its current one first, then the older ones (to find what was saved under them). */
export function actionNames(connector: Migrations, current: string): string[] {
  const older = (connector.migrations ?? []).flatMap((step) => Object.keys(step.renamedActions ?? {}));
  return [
    current,
    ...new Set(older.filter((n) => n !== current && currentActionName(connector, n) === current)),
  ];
}

/** Saved action names (e.g. an account's switched-off actions) under their current names. */
export function currentActionNames(connector: Migrations, names: readonly string[]): string[] {
  return [
    ...new Set(names.map((n) => currentActionName(connector, n)).filter((n): n is string => n !== undefined)),
  ];
}

/**
 * A grouped tool name of this service (`<service>_<action>`) under the action's current name;
 * other names come back as they are.
 */
export function currentToolName(
  connector: Migrations & Pick<ConnectorDefinition, 'id'>,
  tool: string,
): string {
  const prefix = `${connector.id}_`;
  if (!connector.migrations?.length || !tool.startsWith(prefix)) return tool;
  const action = currentActionName(connector, tool.slice(prefix.length));
  return action === undefined ? tool : `${prefix}${action}`;
}

/**
 * Arguments saved for an action (by its current name) at any time, in the current shape. Every
 * step's upgrade runs, each leaving arguments already in its shape alone, since saved arguments
 * carry no version.
 */
export function upgradeInput(
  connector: Migrations,
  action: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const steps = connector.migrations ?? [];
  // The action's name after each step: walk back through later renames.
  const names: string[] = [];
  let name = action;
  for (let i = steps.length - 1; i >= 0; i--) {
    names[i] = name;
    const renamed = Object.entries(steps[i]!.renamedActions ?? {}).find(([, to]) => to === name);
    if (renamed) name = renamed[0];
  }
  let current = input;
  steps.forEach((step, i) => {
    const upgrade = step.inputs?.[names[i]!];
    if (upgrade) current = upgrade(current);
  });
  return current;
}
