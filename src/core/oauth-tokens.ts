import { and, eq, isNotNull, lt, ne, notLike, or, sql } from 'drizzle-orm';
import { resolveProvider } from '../connectors/oauth/providers.js';
import {
  type ConnectorDefinition,
  ConnectorError,
  type FetchLike,
  type OAuthAccess,
  type OAuthProviderSpec,
} from '../connectors/sdk.js';
import type { Db } from '../db/client.js';
import { accountOauth, accounts } from '../db/schema.js';
import type { Semaphore } from '../lib/concurrency.js';
import type { DataKey } from '../lib/crypto.js';
import type { Logger } from '../logger.js';
import { scrubSecrets } from '../ops/scrub.js';
import {
  type AccountKeyMaterial,
  type AccountKeyring,
  notSealedAccount,
  oauthTokensContext,
} from './account-keys.js';
import type { OAuthAppService } from './oauth-apps.js';
import { OAuthProtocolError, refreshTokenSet, revokeTokenSet, type TokenSet } from './oauth-client.js';
import { VaultLockedError } from './vaults.js';

/** Refresh this long before expiry so a token never expires in the middle of a call. */
const REFRESH_MARGIN_MS = 2 * 60_000;
/**
 * How long one refresh may take. It runs on its own clock, not on the call that started it: the
 * provider may rotate the refresh token the moment it gets the request, so a refresh cut short by a
 * cancelled call would lose the only refresh token that still works.
 */
const REFRESH_TIMEOUT_MS = 20_000;
/** An access token that still works this long is used as it is when the provider cannot refresh it. */
const STILL_VALID_MS = 10_000;
/**
 * After a refresh failed for a passing reason (provider down, rate-limited, slow) the next attempt
 * waits: what the provider asked for (Retry-After, at most `COOLDOWN_MAX_MS`), else 5 s doubling
 * with each failure in a row. Calls meanwhile get the same answer at once instead of all asking.
 */
const COOLDOWN_BASE_MS = 5_000;
const COOLDOWN_MAX_MS = 15 * 60_000;

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * Owns the OAuth tokens of connected accounts: stores them encrypted, hands connectors a fresh
 * access token (`ctx.oauth`) and refreshes it under a row lock, so concurrent calls and several
 * hub instances never race a rotating refresh token. A grant the provider no longer accepts marks
 * the account `needs_reauth`.
 */
/** An account not called for this long is idle: its token is kept alive weekly, not hourly. */
export const IDLE_AFTER_MS = 7 * 86_400_000;

/** Token endpoint errors that blame the client (the app), not the user's grant (RFC 6749 §5.2). */
const HUB_APP_REFUSED = new Set(['invalid_client', 'unauthorized_client']);

export class TokenManager {
  private readonly inflight = new Map<string, Promise<TokenSet>>();
  /** Accounts whose last refresh failed for a passing reason, and until when they wait. */
  private readonly cooldowns = new Map<string, Cooldown>();

  constructor(
    private readonly deps: {
      db: Db;
      /** Tokens are encrypted with the account's own data key (see `AccountKeyring`). */
      keys: AccountKeyring;
      apps: OAuthAppService;
      fetch: FetchLike;
      logger: Logger;
      /** How many refreshes may run at once: each holds a database connection (see `refresh`). */
      refreshSlots?: Semaphore;
      /**
       * The hub's own OAuth app (env vars) was refused by the provider: our problem, not the user's,
       * and it breaks every account of the provider at once. Goes to the error tracker (admin alert).
       */
      capture?: (error: Error, context: Record<string, string>) => void;
    },
  ) {}

  /**
   * `key`: the account's data key when the caller already holds it (a brand-new account, see
   * `AccountService.create`), so a sealed account's tokens are stored without opening the vault.
   */
  async store(
    accountId: string,
    input: { providerId: string; appRef: string; tokens: TokenSet },
    tx: Db | Tx = this.deps.db,
    key?: DataKey,
  ): Promise<void> {
    const context = oauthTokensContext(accountId);
    const tokensEncrypted = key
      ? key.encryptJson(input.tokens, context)
      : this.deps.keys.encryptSecret(await this.keyMaterial(accountId, tx), input.tokens, context);
    const values = {
      providerId: input.providerId,
      appRef: input.appRef,
      tokensEncrypted,
      expiresAt: input.tokens.expiresAt ? new Date(input.tokens.expiresAt) : null,
      scopes: input.tokens.scopes,
      refreshedAt: new Date(),
      lastError: null,
    };
    await tx
      .insert(accountOauth)
      .values({ accountId, ...values })
      .onConflictDoUpdate({ target: accountOauth.accountId, set: values });
    this.cooldowns.delete(accountId);
  }

  async load(
    accountId: string,
  ): Promise<{ appRef: string; providerId: string; tokens: TokenSet } | undefined> {
    const [found] = await this.deps.db
      .select({ row: accountOauth, dataKeyEncrypted: accounts.dataKeyEncrypted })
      .from(accountOauth)
      .innerJoin(accounts, eq(accounts.id, accountOauth.accountId))
      .where(eq(accountOauth.accountId, accountId))
      .limit(1);
    if (!found) return undefined;
    const { row, dataKeyEncrypted } = found;
    await this.deps.keys.prepare({ id: accountId, dataKeyEncrypted });
    return {
      appRef: row.appRef,
      providerId: row.providerId,
      tokens: this.decrypt({ id: accountId, dataKeyEncrypted }, row.tokensEncrypted),
    };
  }

  private async keyMaterial(accountId: string, tx: Db | Tx = this.deps.db): Promise<AccountKeyMaterial> {
    const [row] = await tx
      .select({ id: accounts.id, dataKeyEncrypted: accounts.dataKeyEncrypted })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .limit(1);
    if (!row) throw new ConnectorError('auth', 'The account was removed');
    await this.deps.keys.prepare(row);
    return row;
  }

  private decrypt(account: AccountKeyMaterial, envelope: string): TokenSet {
    try {
      return this.deps.keys.decryptSecret<TokenSet>(account, envelope, oauthTokensContext(account.id));
    } catch (error) {
      // A locked vault is not a broken connection: never let it mark the account needs_reauth.
      if (error instanceof VaultLockedError) throw error;
      throw new ConnectorError('auth', 'The stored OAuth tokens cannot be decrypted; reconnect the account');
    }
  }

  /**
   * The `ctx.oauth` of an account: undefined when it was never connected. Refreshes first when the
   * token is about to expire.
   */
  async access(
    connector: ConnectorDefinition,
    account: { id: string; workspaceId: string },
    signal: AbortSignal,
  ): Promise<OAuthAccess | undefined> {
    if (!connector.oauth) return undefined;
    const stored = await this.load(account.id);
    if (!stored) return undefined;
    const provider = resolveProvider(connector.oauth);
    let tokens = stored.tokens;
    const expiresAt = tokens.expiresAt;
    if (expiresAt !== undefined && expiresAt - Date.now() < REFRESH_MARGIN_MS) {
      try {
        tokens = await this.refresh(account, provider, tokens.accessToken, signal, connector);
      } catch (error) {
        // The provider cannot refresh right now (down, rate-limited), but the token in hand works
        // for a while yet: the call goes ahead with it rather than failing a refresh it did not need.
        const passing = error instanceof ConnectorError && error.kind !== 'auth';
        if (!passing || signal.aborted || expiresAt - Date.now() < STILL_VALID_MS) throw error;
      }
    }
    const manager = this;
    return {
      get accessToken() {
        return tokens.accessToken;
      },
      get tokenType() {
        return tokens.tokenType;
      },
      get scopes() {
        return tokens.scopes;
      },
      get expiresAt() {
        return tokens.expiresAt ? new Date(tokens.expiresAt) : undefined;
      },
      get extra() {
        return tokens.extra;
      },
      async refresh() {
        tokens = await manager.refresh(account, provider, tokens.accessToken, signal, connector);
        return tokens.accessToken;
      },
    };
  }

  /**
   * Refreshes the tokens unless someone else already did (the stored access token differs from
   * `staleAccessToken` and is still valid). One refresh per account at a time in this process; the
   * row lock serializes instances. `connector` is the service the account belongs to: the stored
   * OAuth app is used only if it still serves that service (`OAuthAppService.resolve`).
   */
  refresh(
    account: { id: string; workspaceId: string },
    provider: OAuthProviderSpec,
    staleAccessToken: string | undefined,
    signal: AbortSignal,
    connector: ConnectorDefinition,
  ): Promise<TokenSet> {
    let running = this.inflight.get(account.id);
    if (!running) {
      const cooldown = this.cooldowns.get(account.id);
      running =
        cooldown && cooldown.until > Date.now()
          ? this.duringCooldown(account.id, staleAccessToken, cooldown)
          : this.startRefresh(account, provider, staleAccessToken, connector);
    }
    // The caller stops waiting when its call ends; the refresh itself carries on (see REFRESH_TIMEOUT_MS).
    return untilAborted(running, signal);
  }

  /** Waits for the refreshes in flight, so what a provider already rotated is stored (shutdown). */
  async settle(): Promise<void> {
    await Promise.allSettled([...this.inflight.values()]);
  }

  private startRefresh(
    account: { id: string; workspaceId: string },
    provider: OAuthProviderSpec,
    staleAccessToken: string | undefined,
    connector: ConnectorDefinition,
  ): Promise<TokenSet> {
    // A refresh keeps a database connection (the row lock) while it waits for the provider. When
    // many accounts need one in the same moment, or a provider answers slowly, they take turns
    // here instead of taking every connection of the pool.
    const slots = this.deps.refreshSlots;
    const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
    const locked = () => this.refreshLocked(account, provider, staleAccessToken, signal, connector);
    const promise = (slots ? slots.run(locked) : locked()).finally(() => this.inflight.delete(account.id));
    // Every caller may have stopped waiting by the time it fails: that is not an unhandled error.
    promise.catch(() => {});
    this.inflight.set(account.id, promise);
    return promise;
  }

  /**
   * The provider asked to wait (or failed a moment ago): no request now. Another instance may have
   * refreshed meanwhile, so the stored tokens are used when they are newer and fresh.
   */
  private async duringCooldown(accountId: string, staleAccessToken: string | undefined, cooldown: Cooldown) {
    const stored = await this.load(accountId);
    const current = stored?.tokens;
    if (
      current &&
      staleAccessToken !== undefined &&
      current.accessToken !== staleAccessToken &&
      (current.expiresAt === undefined || current.expiresAt - Date.now() > REFRESH_MARGIN_MS)
    )
      return current;
    throw new ConnectorError(cooldown.kind, cooldown.message, {
      retryAfterSeconds: Math.max(1, Math.ceil((cooldown.until - Date.now()) / 1000)),
    });
  }

  private async refreshLocked(
    account: { id: string; workspaceId: string },
    provider: OAuthProviderSpec,
    staleAccessToken: string | undefined,
    signal: AbortSignal,
    connector: ConnectorDefinition,
  ): Promise<TokenSet> {
    let failure:
      | {
          error: ConnectorError;
          grantInvalid: boolean;
          message: string;
          /** The provider's OAuth error code, or the error's class for network failures. */
          code?: string;
          status?: number;
        }
      | undefined;
    const result = await this.deps.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(accountOauth)
        .where(eq(accountOauth.accountId, account.id))
        .for('update')
        .limit(1);
      if (!row) throw new ConnectorError('auth', 'The account is not connected yet');
      const current = this.decrypt(await this.keyMaterial(account.id, tx), row.tokensEncrypted);
      const fresh = current.expiresAt === undefined || current.expiresAt - Date.now() > REFRESH_MARGIN_MS;
      if (staleAccessToken !== undefined && current.accessToken !== staleAccessToken && fresh) return current;

      const app = await this.deps.apps.resolve(account.workspaceId, row.appRef, connector);
      if (!app) {
        failure = {
          error: new ConnectorError(
            'auth',
            'The OAuth app this account was connected with was removed or no longer fits the service; reconnect it',
          ),
          grantInvalid: true,
          message: 'OAuth app removed',
          code: 'app_removed',
        };
        return undefined;
      }
      try {
        const next = await refreshTokenSet({ provider, app, current, fetch: this.deps.fetch, signal });
        await this.store(account.id, { providerId: row.providerId, appRef: row.appRef, tokens: next }, tx);
        return next;
      } catch (error) {
        const protocol = error instanceof OAuthProtocolError ? error : undefined;
        const message = protocol?.message ?? (error as Error).message;
        const detail = {
          code: protocol?.code ?? (error as Error).name,
          ...(protocol?.status ? { status: protocol.status } : {}),
        };
        if (protocol?.grantInvalid) {
          failure = {
            error: new ConnectorError(
              'auth',
              `${provider.name} no longer accepts this connection: ${message}`,
            ),
            grantInvalid: true,
            message,
            ...detail,
          };
          return undefined;
        }
        // The provider refused the hub's own client id or secret (revoked, rotated, app suspended):
        // every account of the provider fails the same way and reconnecting will not help. The
        // admins hear of it once per provider (error group); users see a temporary failure.
        if (protocol && HUB_APP_REFUSED.has(protocol.code) && app.ref.startsWith('env:'))
          this.deps.capture?.(
            new Error(
              `${provider.name} refused the hub's OAuth app (${protocol.code}) when refreshing a token`,
            ),
            { provider: provider.id, code: protocol.code },
          );
        // A passing failure: wait before the next attempt, as long as the provider asked if it did.
        const kind = protocol?.status === 429 ? 'rate_limited' : 'upstream';
        const text = `Could not refresh the ${provider.name} token: ${message}`;
        const waitMs = this.coolDown(account.id, kind, text, protocol?.retryAfterMs);
        failure = {
          error: new ConnectorError(kind, text, { retryAfterSeconds: Math.ceil(waitMs / 1000) }),
          grantInvalid: false,
          message,
          ...detail,
        };
        return undefined;
      }
    });
    if (result) return result;
    const { error, grantInvalid, message, code, status } = failure!;
    await this.deps.db
      .update(accountOauth)
      .set({ lastError: message.slice(0, 500) })
      .where(eq(accountOauth.accountId, account.id));
    if (grantInvalid) {
      await this.deps.db
        .update(accounts)
        .set({ status: 'needs_reauth', statusMessage: error.message.slice(0, 500) })
        .where(eq(accounts.id, account.id));
    }
    // Why it failed, so a transient failure (a 5xx, a timeout) can be told from a broken grant
    // in the logs. The provider's words carry no tokens, and are scrubbed all the same.
    this.deps.logger.warn(
      {
        account: account.id,
        provider: provider.id,
        grantInvalid,
        ...(code ? { code } : {}),
        ...(status ? { status } : {}),
        reason: scrubSecrets(message, 200),
      },
      'OAuth token refresh failed',
    );
    throw error;
  }

  /** Remembers a passing refresh failure; returns how long the account waits before the next try. */
  private coolDown(
    accountId: string,
    kind: Cooldown['kind'],
    message: string,
    retryAfterMs?: number,
  ): number {
    const now = Date.now();
    const failures = (this.cooldowns.get(accountId)?.failures ?? 0) + 1;
    const waitMs = Math.min(
      retryAfterMs !== undefined ? Math.max(retryAfterMs, 1_000) : COOLDOWN_BASE_MS * 2 ** (failures - 1),
      COOLDOWN_MAX_MS,
    );
    // Accounts that were never retried (removed, idle) are forgotten once their wait is over.
    if (this.cooldowns.size >= 1_000) {
      for (const [id, entry] of this.cooldowns) if (entry.until <= now) this.cooldowns.delete(id);
    }
    this.cooldowns.set(accountId, { until: now + waitMs, failures, kind, message });
    return waitMs;
  }

  /**
   * Re-encrypts tokens stored before per-account keys (master-key envelopes) with their account's
   * data key. Run after `AccountService.upgradeEncryption` gave every account a key; rows that
   * changed meanwhile (a refresh) are skipped and already use the new scheme.
   */
  async upgradeEncryption(): Promise<{ upgraded: number; failed: number }> {
    const result = { upgraded: 0, failed: 0 };
    const rows = await this.deps.db
      .select({ row: accountOauth, dataKeyEncrypted: accounts.dataKeyEncrypted })
      .from(accountOauth)
      .innerJoin(accounts, eq(accounts.id, accountOauth.accountId))
      .where(and(isNotNull(accounts.dataKeyEncrypted), notLike(accountOauth.tokensEncrypted, 'd1.%')));
    for (const { row, dataKeyEncrypted } of rows) {
      const account = { id: row.accountId, dataKeyEncrypted };
      try {
        const tokens = this.deps.keys.decryptSecret(
          account,
          row.tokensEncrypted,
          oauthTokensContext(account.id),
        );
        const updated = await this.deps.db
          .update(accountOauth)
          .set({
            tokensEncrypted: this.deps.keys.encryptSecret(account, tokens, oauthTokensContext(account.id)),
          })
          .where(
            and(
              eq(accountOauth.accountId, row.accountId),
              eq(accountOauth.tokensEncrypted, row.tokensEncrypted),
            ),
          )
          .returning({ id: accountOauth.accountId });
        if (updated.length) result.upgraded++;
      } catch {
        result.failed++;
      }
    }
    return result;
  }

  /**
   * Accounts whose access token should be refreshed ahead of time: it expires before `before` and
   * the account is in use (called, or connected, within `IDLE_AFTER_MS`). Accounts nobody calls
   * are most of them at any moment, and refreshing each one every hour is the largest recurring
   * load of the hub for no benefit: their token is refreshed by the next call that needs it. An
   * idle account is still refreshed once per `IDLE_AFTER_MS`, which keeps refresh tokens that
   * expire without use alive (Microsoft: 90 days) and notices a revoked grant.
   */
  async expiring(
    before: Date,
    now = new Date(),
  ): Promise<{ accountId: string; workspaceId: string; connectorId: string }[]> {
    const idleSince = new Date(now.getTime() - IDLE_AFTER_MS);
    return this.deps.db
      .select({
        accountId: accountOauth.accountId,
        workspaceId: accounts.workspaceId,
        connectorId: accounts.connectorId,
      })
      .from(accountOauth)
      .innerJoin(accounts, eq(accounts.id, accountOauth.accountId))
      .where(
        and(
          isNotNull(accountOauth.expiresAt),
          lt(accountOauth.expiresAt, before),
          eq(accounts.enabled, true),
          // needs_reauth accounts wait for the user
          ne(accounts.status, 'needs_reauth'),
          notSealedAccount(),
          or(
            sql`coalesce(${accounts.lastUsedAt}, ${accounts.createdAt}) > ${idleSince.toISOString()}::timestamptz`,
            lt(accountOauth.expiresAt, idleSince),
          ),
        ),
      );
  }

  /** Revokes the account's grant at the provider (best effort) — before the account is deleted. */
  async revoke(connector: ConnectorDefinition, account: { id: string; workspaceId: string }): Promise<void> {
    if (!connector.oauth) return;
    const stored = await this.load(account.id).catch(() => undefined);
    if (!stored) return;
    const app = await this.deps.apps.resolve(account.workspaceId, stored.appRef, connector);
    if (!app) return;
    await revokeTokenSet({
      provider: resolveProvider(connector.oauth),
      app,
      tokens: stored.tokens,
      fetch: this.deps.fetch,
      signal: AbortSignal.timeout(5000),
    });
  }
}

interface Cooldown {
  until: number;
  /** Failed refreshes in a row; the wait doubles with each. */
  failures: number;
  kind: 'rate_limited' | 'upstream';
  message: string;
}

/** `promise`, or the signal's reason as soon as it aborts (the work behind the promise goes on). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
