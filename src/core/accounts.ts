import { and, asc, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { currentActionNames, schemaVersion, upgradeAccount } from '../connectors/migrations.js';
import type { ConnectorResolver } from '../connectors/registry.js';
import {
  type AccountContext,
  type ConnectorDefinition,
  ConnectorError,
  type ConnectorLogger,
  type StoredAccount,
  type TestResult,
} from '../connectors/sdk.js';
import type { Db, DbExecutor } from '../db/client.js';
import {
  type AccountSettings,
  accessRules,
  accountOauth,
  accountShares,
  accounts,
  oauthConnectStates,
  pendingCalls,
  personas,
  toolCalls,
  workspaceMembers,
  workspaces,
} from '../db/schema.js';
import type { DataKey } from '../lib/crypto.js';
import { AppError, badRequest, conflict, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { boundFetch, type NetworkPolicy } from '../lib/network.js';
import { checkRevision, nextRevision, untilWritten } from '../lib/revisions.js';
import { slugify } from '../lib/slug.js';
import { SEALED_KEY_PREFIX } from '../lib/vault.js';
import { type AccountKeyring, oauthTokensContext } from './account-keys.js';
import type { FileStore } from './files.js';
import type { TokenManager } from './oauth-tokens.js';
import { VaultLockedError, type VaultService } from './vaults.js';

export type AccountRow = typeof accounts.$inferSelect;

export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Names that select accounts in tool calls (`account: "all"`, `"mine"`), never given to one. */
const RESERVED_NAMES = new Set(['all', 'mine']);

/** A name the user (or their AI) picks for an account: the short key tool calls address it by. */
export const AccountName = z
  .string()
  .regex(ACCOUNT_NAME, 'use 1-32 lowercase letters, digits, "-" or "_"')
  .refine((name) => !RESERVED_NAMES.has(name), 'this name is reserved, pick another one');

/** Account as returned by the API: never contains credentials. */
export interface AccountView {
  id: string;
  connectorId: string;
  name: string;
  label: string;
  description: string | null;
  config: Record<string, unknown>;
  hasCredentials: boolean;
  enabled: boolean;
  status: AccountRow['status'];
  statusMessage: string | null;
  identity: string | null;
  settings: AccountSettings;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  checkedAt: string | null;
}

export function toAccountView(row: AccountRow): AccountView {
  return {
    id: row.id,
    connectorId: row.connectorId,
    name: row.name,
    label: row.label,
    description: row.description,
    config: row.config,
    hasCredentials: Boolean(row.credentialsEncrypted),
    enabled: row.enabled,
    status: row.status,
    statusMessage: row.statusMessage,
    identity: typeof row.metadata.identity === 'string' ? row.metadata.identity : null,
    settings: row.settings,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    checkedAt: row.checkedAt?.toISOString() ?? null,
  };
}

/** How long a messenger account's copy of the chats may be kept, in days (the choices on the account page). */
export const MESSAGE_RETENTION_DAYS = [30, 90, 365] as const;
/** What a newly connected messenger account starts with. */
export const DEFAULT_MESSAGE_RETENTION_DAYS = 90;

/** How fresh "last used" is kept (see `AccountService.touch`). */
export const TOUCH_RESOLUTION_MS = 60_000;

const AccountSettingsInput = z.object({
  disabledActions: z.array(z.string()).optional(),
  /** Messengers only. Null: keep the messages while the account stays connected. */
  keepMessagesDays: z
    .number()
    .refine((days) => (MESSAGE_RETENTION_DAYS as readonly number[]).includes(days), {
      message: `one of ${MESSAGE_RETENTION_DAYS.join(', ')}`,
    })
    .nullable()
    .optional(),
});

export const CreateAccountInput = z.object({
  connectorId: z.string().min(1),
  name: AccountName.optional(),
  label: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  credentials: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  settings: AccountSettingsInput.optional(),
});
export type CreateAccountInput = z.infer<typeof CreateAccountInput>;

export const UpdateAccountInput = z.object({
  name: AccountName.optional(),
  label: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  /** Replaces the whole config. */
  config: z.record(z.string(), z.unknown()).optional(),
  /** Merged into the stored credentials (send only the fields that change). */
  credentials: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  /** Only the settings named here change. */
  settings: AccountSettingsInput.optional(),
});
export type UpdateAccountInput = z.infer<typeof UpdateAccountInput>;

function parseWith<T extends z.ZodType>(schema: T, value: unknown, what: string): z.output<T> {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw badRequest(
      `Invalid ${what}`,
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

function hasAnyValue(record: Record<string, unknown>): boolean {
  return Object.values(record).some((v) => v !== undefined && v !== null && v !== '');
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: string; cause?: { code?: string } })?.code ?? (error as any)?.cause?.code;
  return code === '23505';
}

/**
 * Manages connected accounts: validation against the connector's schemas, credential
 * encryption, and building the per-account context handed to connectors.
 */
/** How many accounts a workspace may have (implemented by the billing layer). */
export interface AccountLimits {
  /**
   * Throws when the plan that pays for the new account is full. `ownerUserId`: whose it will be (in
   * a team a member, or `null` for the team's own); it decides whose plan pays in some teams.
   */
  assertCanAddAccount(workspaceId: string, ownerUserId?: string | null): Promise<void>;
}

/**
 * Whose a new account is. In a personal workspace it is always its owner's (the default). In a
 * team it must be said: a member's own account (`userId`) or the team's (`null`, see `teams.ts`).
 */
export interface AccountOwnerInput {
  userId: string | null;
}

/**
 * The label an account gets from its identity when nobody named it: connecting labels it with the
 * service name, and the logo already says the service, so "danel@example.com" tells more.
 */
export function identityLabel(identity: string): string {
  return identity.slice(0, 100);
}

/**
 * Work another subsystem does at the service's side before an account is deleted, best effort: a
 * messenger session logs out, so no device named after the hub stays signed in to the person's
 * account (OAuth grants are revoked by `AccountService` itself). Failures never stop the deletion.
 */
export type AccountRemovalHook = (
  account: AccountRow,
  connector: ConnectorDefinition | undefined,
) => Promise<void>;

export class AccountService {
  private readonly removalHooks: AccountRemovalHook[] = [];

  constructor(
    private readonly db: Db,
    private readonly connectors: ConnectorResolver,
    private readonly keys: AccountKeyring,
    private readonly network: NetworkPolicy,
    /** OAuth tokens of OAuth-connected services (`ctx.oauth`). */
    private readonly tokens?: TokenManager,
    /** Plan limits on the number of accounts (billing layer); without it any number is allowed. */
    private readonly limits?: AccountLimits,
    /**
     * Vault public keys: new accounts of a personal workspace whose owner has a vault are sealed to
     * it (see `docs/VAULTS.md`). Without it every account is wrapped by the master key.
     */
    private readonly vaults?: Pick<VaultService, 'publicKey'>,
    /** Files tools pass between each other (`ctx.files`); without it connectors get none. */
    private readonly files?: Pick<FileStore, 'forWorkspace'>,
  ) {}

  /** Throws when the plan that would pay for one more account (see `AccountLimits`) is full. */
  async assertCanCreate(workspaceId: string, ownerUserId?: string | null): Promise<void> {
    await this.limits?.assertCanAddAccount(workspaceId, ownerUserId);
  }

  async list(workspaceId: string): Promise<AccountRow[]> {
    return this.db
      .select()
      .from(accounts)
      .where(eq(accounts.workspaceId, workspaceId))
      .orderBy(asc(accounts.connectorId), asc(accounts.createdAt));
  }

  /**
   * What the dashboard menu shows of a workspace's accounts, counted in the database (every page
   * asks, and a workspace may have many): how many switched-on accounts need a fix, and whether any
   * is sealed in a vault.
   */
  async attention(workspaceId: string): Promise<{ broken: number; sealed: boolean }> {
    const [row] = await this.db
      .select({
        broken:
          sql<number>`count(*) filter (where ${accounts.enabled} and ${accounts.status} <> 'active')`.mapWith(
            Number,
          ),
        sealed: sql<boolean>`coalesce(bool_or(${accounts.dataKeyEncrypted} like ${`${SEALED_KEY_PREFIX}%`}), false)`,
      })
      .from(accounts)
      .where(eq(accounts.workspaceId, workspaceId));
    return { broken: row?.broken ?? 0, sealed: row?.sealed ?? false };
  }

  async get(workspaceId: string, accountId: string): Promise<AccountRow> {
    const [row] = await this.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.workspaceId, workspaceId), eq(accounts.id, accountId)))
      .limit(1);
    if (!row) throw notFound('Account');
    return row;
  }

  /**
   * The accounts of many workspaces in one read, for background passes over everyone (chunked, so
   * the query stays small however many workspaces there are).
   */
  async listMany(workspaceIds: string[]): Promise<AccountRow[]> {
    return this.inChunks(workspaceIds, (ids) => inArray(accounts.workspaceId, ids));
  }

  /** Accounts by id, across workspaces, for background passes. */
  async byIds(accountIds: string[]): Promise<AccountRow[]> {
    return this.inChunks(accountIds, (ids) => inArray(accounts.id, ids));
  }

  private async inChunks(ids: string[], where: (ids: string[]) => SQL): Promise<AccountRow[]> {
    const out: AccountRow[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      out.push(
        ...(await this.db
          .select()
          .from(accounts)
          .where(where(ids.slice(i, i + 500)))),
      );
    }
    return out;
  }

  /** Any workspace's account by id, for background work that starts from an account (triggers). */
  async byId(accountId: string): Promise<AccountRow | undefined> {
    const [row] = await this.db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
    return row;
  }

  async findByName(workspaceId: string, connectorId: string, name: string): Promise<AccountRow | undefined> {
    const [row] = await this.db
      .select()
      .from(accounts)
      .where(
        and(
          eq(accounts.workspaceId, workspaceId),
          eq(accounts.connectorId, connectorId),
          eq(accounts.name, name),
        ),
      )
      .limit(1);
    return row;
  }

  private async connector(workspaceId: string, connectorId: string): Promise<ConnectorDefinition> {
    const connector = await this.connectors.get(workspaceId, connectorId);
    if (!connector) throw badRequest(`Unknown service "${connectorId}"`);
    return connector;
  }

  /** The first free name among `bases`, then the first one numbered (`work_2`, `work_3`…). */
  private async uniqueName(workspaceId: string, connectorId: string, bases: string[]): Promise<string> {
    const valid = bases.filter((b) => ACCOUNT_NAME.test(b) && !RESERVED_NAMES.has(b));
    const roots = valid.length ? valid : ['account'];
    for (const root of roots) {
      if (!(await this.findByName(workspaceId, connectorId, root))) return root;
    }
    const root = roots[0]!;
    for (let i = 2; i < 100; i++) {
      const candidate = `${root.slice(0, 28)}_${i}`;
      if (!(await this.findByName(workspaceId, connectorId, candidate))) return candidate;
    }
    throw conflict('Could not find a free account name');
  }

  /**
   * Who a new account belongs to and the name it gets: in a team a member's accounts are named
   * after them (`ann`, then `ann_work`), so "Ann's mail" is easy to say; elsewhere after the label.
   */
  private async ownerAndName(
    workspaceId: string,
    connectorId: string,
    label: string,
    owner: AccountOwnerInput | undefined,
  ): Promise<{ ownerUserId: string | null; name: string; sealable: boolean }> {
    const [workspace] = await this.db
      .select({ kind: workspaces.kind })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!workspace) throw notFound('Workspace');
    const fromLabel = slugify(label) || connectorId;
    if (workspace.kind !== 'team') {
      const [member] = await this.db
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, 'owner')))
        .limit(1);
      const name = await this.uniqueName(workspaceId, connectorId, [fromLabel]);
      // Personal workspaces only: a team's accounts are used by several members (PR 3 of the vault plan).
      return { ownerUserId: owner?.userId ?? member?.userId ?? null, name, sealable: true };
    }
    if (owner === undefined) throw badRequest('Say whose account this is: a member’s or the team’s');
    if (owner.userId === null) {
      return {
        ownerUserId: null,
        name: await this.uniqueName(workspaceId, connectorId, [fromLabel]),
        sealable: false,
      };
    }
    const [member] = await this.db
      .select({ handle: workspaceMembers.handle })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, owner.userId)))
      .limit(1);
    if (!member) throw badRequest('Only members of the team can connect accounts to it');
    const handle = member.handle ?? 'member';
    const fromBoth = `${handle}_${fromLabel}`.slice(0, 32).replace(/[-_]+$/, '');
    return {
      ownerUserId: owner.userId,
      name: await this.uniqueName(workspaceId, connectorId, [handle, fromBoth]),
      sealable: false,
    };
  }

  /**
   * `opts.secrets` stores more of the new account's secrets (e.g. OAuth tokens) in the same
   * transaction, encrypted with the fresh data key it is handed. A sealed account needs only its
   * owner's public key to be created, so this works in a request that cannot open the vault (a
   * browser not yet approved); without it, opening the key again would fail there.
   */
  async create(
    workspaceId: string,
    rawInput: CreateAccountInput,
    owner?: AccountOwnerInput,
    opts: { secrets?: (account: AccountRow, key: DataKey, tx: DbExecutor) => Promise<void> } = {},
  ): Promise<AccountRow> {
    const input = parseWith(CreateAccountInput, rawInput, 'account');
    const connector = await this.connector(workspaceId, input.connectorId);
    const placed = await this.ownerAndName(workspaceId, connector.id, input.label, owner);
    await this.assertCanCreate(workspaceId, placed.ownerUserId);
    const name = input.name ?? placed.name;
    const config = parseWith(connector.config, input.config, 'config');
    const credentials = parseWith(connector.credentials, input.credentials, 'credentials');
    const disabledActions = this.validateDisabledActions(connector, input.settings?.disabledActions);
    const keepMessagesDays = this.messageRetention(connector, input.settings?.keepMessagesDays, {
      fallback: DEFAULT_MESSAGE_RETENTION_DAYS,
    });

    const id = newId('acc');
    const hasCredentials = Object.keys(connector.credentials.shape).length > 0;
    // Messengers stay on the master key until their background ingest can seal to the public key
    // alone (stage 4 in docs/VAULTS.md).
    const sealTo =
      placed.sealable && placed.ownerUserId && !connector.messenger
        ? await this.vaults?.publicKey(placed.ownerUserId)
        : undefined;
    const { key, wrapped } = this.keys.createKey(id, sealTo);
    try {
      return await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(accounts)
          .values({
            id,
            workspaceId,
            connectorId: connector.id,
            ownerUserId: placed.ownerUserId,
            name,
            label: input.label,
            description: input.description ?? null,
            config,
            dataKeyEncrypted: wrapped,
            credentialsEncrypted: hasCredentials
              ? this.keys.encryptCredentials({ id }, key, credentials)
              : null,
            schemaVersion: schemaVersion(connector),
            enabled: input.enabled ?? true,
            settings: {
              ...(disabledActions ? { disabledActions } : {}),
              ...(keepMessagesDays ? { keepMessagesDays } : {}),
            },
            // OAuth services get their tokens from the connect flow; until then the account is unusable.
            ...(connector.oauth && !(connector.oauth.optional && hasAnyValue(credentials))
              ? { status: 'needs_reauth' as const, statusMessage: 'Not connected yet: connect the account' }
              : {}),
          })
          .returning();
        await opts.secrets?.(row!, key, tx);
        return row!;
      });
    } catch (error) {
      if (isUniqueViolation(error))
        throw new AppError(
          409,
          'account_name_taken',
          `An account named "${name}" already exists for ${connector.name}`,
          {
            name,
          },
        );
      throw error;
    }
  }

  /**
   * Changes what the input names and keeps the rest (settings and credentials are merged into what the
   * account has now). `revision`: the one the caller's form was opened with, so a save over a newer
   * change (another window, a teammate, the AI app) is refused (see src/lib/revisions.ts).
   */
  async update(
    workspaceId: string,
    accountId: string,
    rawInput: UpdateAccountInput,
    revision?: number,
  ): Promise<AccountRow> {
    const input = parseWith(UpdateAccountInput, rawInput, 'account update');
    return untilWritten('This account', async () => {
      const existing = await this.get(workspaceId, accountId);
      checkRevision('This account', existing.revision, revision);
      const connector = await this.connector(workspaceId, existing.connectorId);

      const patch: Partial<typeof accounts.$inferInsert> = {};
      if (input.name !== undefined) patch.name = input.name;
      if (input.label !== undefined) patch.label = input.label;
      if (input.description !== undefined) patch.description = input.description;
      if (input.enabled !== undefined) patch.enabled = input.enabled;
      if (input.config !== undefined) patch.config = parseWith(connector.config, input.config, 'config');
      if (input.settings !== undefined) {
        const settings: AccountSettings = { ...existing.settings };
        if (input.settings.disabledActions !== undefined)
          settings.disabledActions =
            this.validateDisabledActions(connector, input.settings.disabledActions) ?? [];
        if (input.settings.keepMessagesDays !== undefined) {
          const days = this.messageRetention(connector, input.settings.keepMessagesDays, {});
          if (days) settings.keepMessagesDays = days;
          else delete settings.keepMessagesDays;
        }
        patch.settings = settings;
      }
      if (input.credentials !== undefined) {
        await this.prepareKeys(existing);
        const saved = existing.credentialsEncrypted
          ? this.keys.decryptCredentials<Record<string, unknown>>(existing, existing.credentialsEncrypted)
          : {};
        // The new values are in the current shape; what they leave as it was is brought up to it
        // first. Old values that cannot be carried over are dropped (the new ones replace them).
        const upgraded = upgradeAccount(connector, existing.schemaVersion, {
          config: patch.config ?? existing.config,
          credentials: saved,
        });
        const current = upgraded.ok
          ? upgraded.stored
          : { config: patch.config ?? existing.config, credentials: {} };
        const merged = parseWith(
          connector.credentials,
          { ...current.credentials, ...input.credentials },
          'credentials',
        );
        patch.config = parseWith(connector.config, current.config, 'config');
        const { key, dataKeyEncrypted } = this.dataKeyFor(existing);
        patch.dataKeyEncrypted = dataKeyEncrypted;
        patch.credentialsEncrypted = this.keys.encryptCredentials(existing, key, merged);
        patch.schemaVersion = schemaVersion(connector);
        // New credentials: give the account a fresh chance.
        patch.status = 'active';
        patch.statusMessage = null;
      }
      if (Object.keys(patch).length === 0) return existing;
      try {
        const [row] = await this.db
          .update(accounts)
          .set({ ...patch, revision: nextRevision(accounts.revision) })
          .where(
            and(
              eq(accounts.workspaceId, workspaceId),
              eq(accounts.id, accountId),
              eq(accounts.revision, existing.revision),
              // Credentials are merged into what was read: a token a connector rotated meanwhile
              // (which leaves the revision alone) is not written over.
              input.credentials !== undefined ? this.unchanged(existing) : undefined,
            ),
          )
          .returning();
        return row;
      } catch (error) {
        if (isUniqueViolation(error))
          throw new AppError(409, 'account_name_taken', `An account named "${input.name}" already exists`, {
            name: input.name,
          });
        throw error;
      }
    });
  }

  /** Registers work to do at the service's side before an account is deleted (see `AccountRemovalHook`). */
  onRemove(hook: AccountRemovalHook): void {
    this.removalHooks.push(hook);
  }

  async delete(workspaceId: string, accountId: string): Promise<void> {
    const existing = await this.get(workspaceId, accountId);
    const connector = await this.connectors.get(workspaceId, existing.connectorId);
    // Best effort: tell the provider to drop the grant so a deleted account leaves no live token.
    if (connector?.oauth && this.tokens) await this.tokens.revoke(connector, existing).catch(() => {});
    for (const hook of this.removalHooks) await hook(existing, connector).catch(() => {});
    const deleted = await this.db
      .delete(accounts)
      .where(and(eq(accounts.workspaceId, workspaceId), eq(accounts.id, accountId)))
      .returning({ id: accounts.id });
    if (deleted.length === 0) throw notFound('Account');
  }

  /**
   * Moves an account to another workspace of its owner: a member leaving a team takes their own
   * accounts along instead of losing them (or leaving their keys with the team). What belonged to
   * the team's setup stays behind: its access rules, shares, held-back calls and persona lists;
   * the team's activity log keeps the calls but no longer points at the account.
   *
   * Throws when the account cannot work in the other workspace (a service the team added itself,
   * or tokens from the team's own OAuth app); the caller deletes it instead.
   */
  async move(
    fromWorkspaceId: string,
    accountId: string,
    to: { workspaceId: string; ownerUserId: string },
  ): Promise<AccountRow> {
    const row = await this.get(fromWorkspaceId, accountId);
    if (!(await this.connectors.get(to.workspaceId, row.connectorId))) {
      throw badRequest(`The service of account "${row.name}" is not available there`);
    }
    const [oauth] = await this.db
      .select({ appRef: accountOauth.appRef })
      .from(accountOauth)
      .where(eq(accountOauth.accountId, accountId))
      .limit(1);
    if (oauth && !oauth.appRef.startsWith('env:')) {
      throw badRequest(`Account "${row.name}" was connected through the team's own OAuth app`);
    }
    const name = await this.uniqueName(to.workspaceId, row.connectorId, [row.name]);
    return this.db.transaction(async (tx) => {
      await tx.delete(accessRules).where(eq(accessRules.accountId, accountId));
      await tx.delete(accountShares).where(eq(accountShares.accountId, accountId));
      await tx.delete(pendingCalls).where(eq(pendingCalls.accountId, accountId));
      await tx.delete(oauthConnectStates).where(eq(oauthConnectStates.accountId, accountId));
      await tx
        .update(personas)
        .set({ accountIds: sql`array_remove(${personas.accountIds}, ${accountId})` })
        .where(
          and(eq(personas.workspaceId, fromWorkspaceId), sql`${accountId} = any(${personas.accountIds})`),
        );
      await tx
        .update(toolCalls)
        .set({ accountId: null })
        .where(and(eq(toolCalls.workspaceId, fromWorkspaceId), eq(toolCalls.accountId, accountId)));
      const [moved] = await tx
        .update(accounts)
        .set({ workspaceId: to.workspaceId, ownerUserId: to.ownerUserId, name })
        .where(and(eq(accounts.id, accountId), eq(accounts.workspaceId, fromWorkspaceId)))
        .returning();
      return moved!;
    });
  }

  /** Accounts of a workspace that belong to one member. */
  async ownedBy(workspaceId: string, userId: string): Promise<AccountRow[]> {
    return this.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.workspaceId, workspaceId), eq(accounts.ownerUserId, userId)))
      .orderBy(asc(accounts.createdAt));
  }

  /** Owner of each account (team workspaces: who may use and manage it, see `security/members.ts`). */
  /** Which of these workspaces are teams (one read however many there are). */
  async teamWorkspaces(workspaceIds: readonly string[]): Promise<Set<string>> {
    if (workspaceIds.length === 0) return new Set();
    const rows = await this.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(inArray(workspaces.id, [...new Set(workspaceIds)]), eq(workspaces.kind, 'team')));
    return new Set(rows.map((r) => r.id));
  }

  async owners(workspaceId: string, ids?: string[]): Promise<{ id: string; ownerUserId: string | null }[]> {
    return this.db
      .select({ id: accounts.id, ownerUserId: accounts.ownerUserId })
      .from(accounts)
      .where(and(eq(accounts.workspaceId, workspaceId), ids ? inArray(accounts.id, ids) : undefined));
  }

  private async oauthAccess(connector: ConnectorDefinition, row: AccountRow, signal: AbortSignal) {
    try {
      return this.tokens ? await this.tokens.access(connector, row, signal) : undefined;
    } catch (error) {
      if (error instanceof VaultLockedError) throw lockedAccount(await this.keys.lockedError());
      throw error;
    }
  }

  /** {@link isSealed} for a row already in hand (no query). */
  sealed(row: Pick<AccountRow, 'id' | 'dataKeyEncrypted'>): boolean {
    return this.keys.isSealed(row);
  }

  /** True when the account's key is sealed to its owner's vault (only a request can open it). */
  async isSealed(accountId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: accounts.id, dataKeyEncrypted: accounts.dataKeyEncrypted })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .limit(1);
    return row !== undefined && this.keys.isSealed(row);
  }

  /**
   * Throws a user-safe 423 when the account is sealed and this request cannot open its vault, e.g.
   * before sending the user to a provider to reconnect it from a browser that is not approved yet.
   */
  async assertCanOpen(row: AccountRow): Promise<void> {
    await this.prepareKeys(row);
  }

  /** Opens the caller's vault when the account is sealed; a locked vault is a user-safe error. */
  private async prepareKeys(row: AccountRow): Promise<void> {
    await this.keys.prepare(row);
    if (this.keys.isSealed(row)) {
      try {
        this.keys.openKey(row);
      } catch (error) {
        if (error instanceof VaultLockedError) throw lockedAccount(await this.keys.lockedError());
        throw error;
      }
    }
  }

  /** The account's data key, creating one for accounts that predate envelope encryption. */
  private dataKeyFor(row: AccountRow): { key: DataKey; dataKeyEncrypted: string } {
    if (row.dataKeyEncrypted) {
      return { key: this.keys.openKey(row), dataKeyEncrypted: row.dataKeyEncrypted };
    }
    const { key, wrapped } = this.keys.createKey(row.id);
    return { key, dataKeyEncrypted: wrapped };
  }

  /**
   * Brings every account to the current encryption scheme: gives legacy accounts their own data
   * key (re-encrypting their credentials with it) and re-wraps data keys that were wrapped with a
   * previous master key. Idempotent and safe to run concurrently on several instances: each row
   * is only updated if it has not changed since it was read.
   */
  async upgradeEncryption(): Promise<{ upgraded: number; rewrapped: number; failed: number }> {
    const result = { upgraded: 0, rewrapped: 0, failed: 0 };
    const rows = await this.db.select().from(accounts);
    for (const row of rows) {
      try {
        // Sealed accounts are already on the newest scheme and cannot be opened here anyway.
        if (this.keys.isSealed(row)) continue;
        if (!row.dataKeyEncrypted || this.keys.isLegacy(row.credentialsEncrypted)) {
          const { key, dataKeyEncrypted } = this.dataKeyFor(row);
          const credentials = row.credentialsEncrypted
            ? this.keys.encryptCredentials(
                row,
                key,
                this.keys.decryptCredentials(row, row.credentialsEncrypted),
              )
            : null;
          const updated = await this.db
            .update(accounts)
            .set({
              dataKeyEncrypted,
              credentialsEncrypted: credentials,
              updatedAt: sql`${accounts.updatedAt}`,
            })
            .where(and(eq(accounts.id, row.id), this.unchanged(row)))
            .returning({ id: accounts.id });
          if (updated.length) result.upgraded++;
        } else if (this.keys.needsRewrap(row)) {
          const updated = await this.db
            .update(accounts)
            .set({ dataKeyEncrypted: this.keys.rewrap(row), updatedAt: sql`${accounts.updatedAt}` })
            .where(and(eq(accounts.id, row.id), this.unchanged(row)))
            .returning({ id: accounts.id });
          if (updated.length) result.rewrapped++;
        }
      } catch {
        // Unreadable with the configured keys (e.g. a missing previous key): leave it as is.
        result.failed++;
      }
    }
    return result;
  }

  /**
   * Opens every account the server can open by itself (not sealed to a user's vault): its data
   * key, credentials and stored OAuth tokens. Changes nothing; for checking a restored backup with
   * the configured keys (`backup:verify`). Sealed accounts only open with their owner's vault.
   */
  async checkReadable(): Promise<{ readable: number; sealed: number; unreadable: string[] }> {
    const result = { readable: 0, sealed: 0, unreadable: [] as string[] };
    const rows = await this.db
      .select({
        id: accounts.id,
        dataKeyEncrypted: accounts.dataKeyEncrypted,
        credentialsEncrypted: accounts.credentialsEncrypted,
        oauthTokensEncrypted: accountOauth.tokensEncrypted,
      })
      .from(accounts)
      .leftJoin(accountOauth, eq(accountOauth.accountId, accounts.id))
      .orderBy(asc(accounts.id));
    for (const row of rows) {
      if (this.keys.isSealed(row)) {
        result.sealed++;
        continue;
      }
      try {
        if (row.dataKeyEncrypted) this.keys.openKey(row);
        if (row.credentialsEncrypted) this.keys.decryptCredentials(row, row.credentialsEncrypted);
        if (row.oauthTokensEncrypted)
          this.keys.decryptSecret(row, row.oauthTokensEncrypted, oauthTokensContext(row.id));
        result.readable++;
      } catch {
        result.unreadable.push(row.id);
      }
    }
    return result;
  }

  private unchanged(row: AccountRow) {
    return and(
      row.dataKeyEncrypted === null
        ? isNull(accounts.dataKeyEncrypted)
        : eq(accounts.dataKeyEncrypted, row.dataKeyEncrypted),
      row.credentialsEncrypted === null
        ? isNull(accounts.credentialsEncrypted)
        : eq(accounts.credentialsEncrypted, row.credentialsEncrypted),
    );
  }

  /**
   * The message retention to store: only messengers keep a copy of messages. `undefined` on a
   * messenger takes `fallback` (a new account's default); null means "while connected".
   */
  private messageRetention(
    connector: ConnectorDefinition,
    days: number | null | undefined,
    opts: { fallback?: number },
  ): number | undefined {
    if (!connector.messenger) {
      if (days != null) throw badRequest(`${connector.name} keeps no copy of messages`);
      return undefined;
    }
    return days === undefined ? opts.fallback : (days ?? undefined);
  }

  private validateDisabledActions(
    connector: ConnectorDefinition,
    names: string[] | undefined,
  ): string[] | undefined {
    if (!names) return undefined;
    // Names saved before an update that renamed or removed an action count as the current ones.
    names = currentActionNames(connector, names);
    const known = new Set(connector.actions.map((a) => a.name));
    const unknown = names.filter((n) => !known.has(n));
    if (unknown.length) throw badRequest(`Unknown actions for ${connector.name}: ${unknown.join(', ')}`);
    return [...new Set(names)];
  }

  /**
   * An account saved in an older shape of its service, brought up to date (see
   * `connectors/migrations.ts`) and saved so, unless it changed meanwhile (then the next read does
   * it again). When it cannot be carried over, the account needs a new sign-in: the error marks it
   * so wherever it is used, and says why to the AI and in the panel.
   */
  private async upgradeStored(
    connector: ConnectorDefinition,
    row: AccountRow,
    stored: StoredAccount,
    grantedScopes: readonly string[] | undefined,
  ): Promise<StoredAccount> {
    const upgraded = upgradeAccount(connector, row.schemaVersion, stored, grantedScopes);
    const fresh = upgraded.ok
      ? {
          config: connector.config.safeParse(upgraded.stored.config),
          credentials: connector.credentials.safeParse(upgraded.stored.credentials),
        }
      : undefined;
    if (!upgraded.ok || !fresh?.config.success || !fresh.credentials.success) {
      throw new ConnectorError(
        'auth',
        upgraded.ok
          ? `${connector.name} changed how accounts connect and this account's saved settings no longer fit: connect it again`
          : upgraded.reason,
      );
    }
    const hasCredentials =
      row.credentialsEncrypted !== null || Object.keys(upgraded.stored.credentials).length > 0;
    const { key, dataKeyEncrypted } = this.dataKeyFor(row);
    const credentialsEncrypted = hasCredentials
      ? this.keys.encryptCredentials(row, key, fresh.credentials.data)
      : null;
    const saved = await this.db
      .update(accounts)
      .set({
        config: fresh.config.data,
        dataKeyEncrypted,
        credentialsEncrypted,
        schemaVersion: upgraded.version,
        updatedAt: sql`${accounts.updatedAt}`,
      })
      .where(and(eq(accounts.id, row.id), eq(accounts.revision, row.revision), this.unchanged(row)))
      .returning({ id: accounts.id });
    if (saved.length) {
      row.dataKeyEncrypted = dataKeyEncrypted;
      row.credentialsEncrypted = credentialsEncrypted;
      row.config = fresh.config.data;
      row.schemaVersion = upgraded.version;
    }
    return { config: fresh.config.data, credentials: fresh.credentials.data };
  }

  /** Builds the context a connector receives for one account: decrypted credentials and helpers. */
  async buildContext(
    connector: ConnectorDefinition,
    row: AccountRow,
    options: { signal: AbortSignal; logger: ConnectorLogger },
  ): Promise<AccountContext<unknown, unknown>> {
    await this.prepareKeys(row);
    let credentials: Record<string, unknown> = {};
    if (row.credentialsEncrypted) {
      try {
        credentials = this.keys.decryptCredentials(row, row.credentialsEncrypted);
      } catch (error) {
        if (error instanceof VaultLockedError) throw lockedAccount(await this.keys.lockedError());
        throw new AppError(
          500,
          'credentials_unreadable',
          `Credentials of account "${row.name}" cannot be decrypted`,
        );
      }
    }
    const oauth = await this.oauthAccess(connector, row, options.signal);
    let stored: StoredAccount = { config: row.config, credentials };
    if ((row.schemaVersion ?? 1) < schemaVersion(connector))
      stored = await this.upgradeStored(connector, row, stored, oauth?.scopes);
    const config = parseWith(connector.config, stored.config, `config of account "${row.name}"`);
    credentials = stored.credentials;
    return {
      account: {
        id: row.id,
        name: row.name,
        label: row.label,
        description: row.description ?? undefined,
        identity: typeof row.metadata.identity === 'string' ? row.metadata.identity : undefined,
      },
      config,
      credentials,
      updateCredentials: async (next) => {
        const valid = parseWith(connector.credentials, next, 'credentials');
        const { key, dataKeyEncrypted } = this.dataKeyFor(row);
        await this.db
          .update(accounts)
          .set({ dataKeyEncrypted, credentialsEncrypted: this.keys.encryptCredentials(row, key, valid) })
          .where(eq(accounts.id, row.id));
        row.dataKeyEncrypted = dataKeyEncrypted;
      },
      signal: options.signal,
      logger: options.logger,
      oauth,
      fetch: boundFetch(this.network.fetch, options.signal),
      network: { lookup: this.network.lookup, assertHostAllowed: this.network.assertHostAllowed },
      files: this.files?.forWorkspace(row.workspaceId),
    };
  }

  /** Runs the connector's self-test and stores the outcome (status + identity) on the account. */
  async test(workspaceId: string, accountId: string, logger: ConnectorLogger): Promise<TestResult> {
    const row = await this.get(workspaceId, accountId);
    const connector = await this.connector(workspaceId, row.connectorId);
    if (!connector.test) return { ok: true, message: 'This service has no connection test' };
    let result: TestResult;
    let authFailed = false;
    try {
      const ctx = await this.buildContext(connector, row, { signal: AbortSignal.timeout(30_000), logger });
      result = await connector.test(ctx);
    } catch (error) {
      // A sealed account tested without its vault (a background check) says nothing about the connection.
      if (error instanceof AppError && error.code === 'vault_locked')
        return { ok: false, message: error.message };
      result = { ok: false, message: error instanceof Error ? error.message : String(error) };
      if (error instanceof ConnectorError && error.kind === 'auth') authFailed = true;
    }
    await this.db
      .update(accounts)
      .set({
        status: result.ok ? 'active' : authFailed ? 'needs_reauth' : 'error',
        statusMessage: result.ok ? null : (result.message ?? 'Connection test failed'),
        // Merged in the statement: metadata another writer set meanwhile (e.g. a Telegram key) stays.
        ...(result.identity
          ? { metadata: sql`${accounts.metadata} || ${JSON.stringify({ identity: result.identity })}::jsonb` }
          : {}),
        // Decided in the statement too: a name the user gave it during the test is kept.
        ...(result.identity
          ? {
              label: sql`case when ${accounts.label} = ${connector.name} then ${identityLabel(result.identity)} else ${accounts.label} end`,
            }
          : {}),
        checkedAt: new Date(),
        updatedAt: sql`${accounts.updatedAt}`,
      })
      .where(eq(accounts.id, row.id));
    return result;
  }

  /**
   * Stores the account's identity (mailbox address, username) found by a connection test. An
   * account still labelled with the bare service name (`defaultLabel`, what connecting gives it)
   * is labelled with the identity instead, so two calendars are not both "Google Calendar".
   */
  async setIdentity(accountId: string, identity: string, defaultLabel?: string): Promise<void> {
    await this.db
      .update(accounts)
      .set({
        metadata: sql`${accounts.metadata} || ${JSON.stringify({ identity })}::jsonb`,
        ...(defaultLabel
          ? {
              label: sql`case when ${accounts.label} = ${defaultLabel} then ${identityLabel(identity)} else ${accounts.label} end`,
            }
          : {}),
        updatedAt: sql`${accounts.updatedAt}`,
      })
      .where(eq(accounts.id, accountId));
  }

  async markStatus(accountId: string, status: AccountRow['status'], message: string | null): Promise<void> {
    await this.db.update(accounts).set({ status, statusMessage: message }).where(eq(accounts.id, accountId));
  }

  /**
   * Notes that the account was just used. At most once per {@link TOUCH_RESOLUTION_MS}: every tool
   * call ends here, and rewriting the account row (credentials included) on each one costs a dead
   * row version and WAL for a value shown as "used 3 minutes ago". `lastUsedAt` is what the caller's
   * row says; the statement checks again in case another request touched it since.
   */
  async touch(accountId: string, lastUsedAt?: Date | null): Promise<void> {
    if (lastUsedAt && Date.now() - lastUsedAt.getTime() < TOUCH_RESOLUTION_MS) return;
    const recent = new Date(Date.now() - TOUCH_RESOLUTION_MS).toISOString();
    // Keep updated_at unchanged: using an account is not modifying it.
    await this.db
      .update(accounts)
      .set({ lastUsedAt: new Date(), updatedAt: sql`${accounts.updatedAt}` })
      .where(
        and(
          eq(accounts.id, accountId),
          sql`(${accounts.lastUsedAt} is null or ${accounts.lastUsedAt} < ${recent}::timestamptz)`,
        ),
      );
  }
}

/** A sealed account whose owner's vault this request cannot open (423 Locked). */
function lockedAccount(error: VaultLockedError): AppError {
  return new AppError(423, 'vault_locked', error.message);
}
