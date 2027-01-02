import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { apiTokens, oauthGrants, oauthTokens, users, webSessions } from '../db/schema.js';
import { hashToken } from '../lib/crypto.js';

/**
 * Admin tools for a leaked credential (docs/OPERATIONS.md «Аварии», "утёк токен ИИ-клиента"):
 * given the token itself (found in a public repository, a log, a screenshot), find whose it is and
 * take it back; or list what a person has connected to revoke one. Tokens are stored only as
 * SHA-256 hashes, so a token is found by its hash and is never printed or kept.
 */

export type CredentialKind = 'personal_token' | 'ai_app' | 'browser_session';

export interface FoundCredential {
  kind: CredentialKind;
  /** Token id, grant id (AI app) or session hash prefix (browser). */
  id: string;
  name: string;
  userId: string;
  email: string;
  workspaceId: string | null;
  revoked: boolean;
  lastUsedAt: Date | null;
}

export interface CredentialDeps {
  db: Db;
  revokeToken: (workspaceId: string, id: string) => Promise<void>;
  /** Revokes an AI app's grant with every token issued under it. */
  revokeGrant: (grantId: string) => Promise<void>;
}

/** Whose a token is: personal token, AI app token (access or refresh) or browser session cookie. */
export async function findCredential(db: Db, token: string): Promise<FoundCredential | undefined> {
  const hash = hashToken(token.trim());
  const [pat] = await db
    .select({ token: apiTokens, email: users.email })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(eq(apiTokens.tokenHash, hash))
    .limit(1);
  if (pat)
    return {
      kind: 'personal_token',
      id: pat.token.id,
      name: pat.token.name,
      userId: pat.token.userId,
      email: pat.email,
      workspaceId: pat.token.workspaceId,
      revoked: pat.token.revokedAt !== null,
      lastUsedAt: pat.token.lastUsedAt,
    };
  const [app] = await db
    .select({ grant: oauthGrants, email: users.email })
    .from(oauthTokens)
    .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
    .innerJoin(users, eq(users.id, oauthGrants.userId))
    .where(eq(oauthTokens.tokenHash, hash))
    .limit(1);
  if (app)
    return {
      kind: 'ai_app',
      id: app.grant.id,
      name: app.grant.clientName ?? 'AI app',
      userId: app.grant.userId,
      email: app.email,
      workspaceId: app.grant.workspaceId,
      revoked: app.grant.revokedAt !== null,
      lastUsedAt: app.grant.lastUsedAt,
    };
  const [session] = await db
    .select({ session: webSessions, email: users.email })
    .from(webSessions)
    .innerJoin(users, eq(users.id, webSessions.userId))
    .where(eq(webSessions.tokenHash, hash))
    .limit(1);
  if (session)
    return {
      kind: 'browser_session',
      id: session.session.tokenHash.slice(0, 12),
      name: 'browser session',
      userId: session.session.userId,
      email: session.email,
      workspaceId: null,
      revoked: false,
      lastUsedAt: session.session.lastSeenAt,
    };
  return undefined;
}

/**
 * Finds the token and takes it back: a personal token is revoked, an AI app is disconnected (every
 * token of its grant), a browser session ends. Returns what it was (`already`: it had been revoked
 * before); undefined for an unknown token.
 */
export async function revokeCredential(
  deps: CredentialDeps,
  token: string,
): Promise<(FoundCredential & { already: boolean }) | undefined> {
  const found = await findCredential(deps.db, token);
  if (!found) return undefined;
  if (found.revoked) return { ...found, already: true };
  if (found.kind === 'personal_token') await deps.revokeToken(found.workspaceId!, found.id);
  else if (found.kind === 'ai_app') await deps.revokeGrant(found.id);
  else await deps.db.delete(webSessions).where(eq(webSessions.tokenHash, hashToken(token.trim())));
  return { ...found, revoked: true, already: false };
}

/** A person's personal tokens and AI apps that still work, in every workspace, newest first. */
export async function listCredentials(db: Db, userId: string): Promise<FoundCredential[]> {
  const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  if (!user) return [];
  const tokens = await db
    .select()
    .from(apiTokens)
    .where(and(eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)))
    .orderBy(desc(apiTokens.createdAt));
  const grants = await db
    .select()
    .from(oauthGrants)
    .where(and(eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)))
    .orderBy(desc(oauthGrants.createdAt));
  return [
    ...grants.map((g) => ({
      kind: 'ai_app' as const,
      id: g.id,
      name: g.clientName ?? 'AI app',
      userId,
      email: user.email,
      workspaceId: g.workspaceId,
      revoked: false,
      lastUsedAt: g.lastUsedAt,
    })),
    ...tokens.map((t) => ({
      kind: 'personal_token' as const,
      id: t.id,
      name: t.name,
      userId,
      email: user.email,
      workspaceId: t.workspaceId,
      revoked: false,
      lastUsedAt: t.lastUsedAt,
    })),
  ];
}

/** Revokes one of a person's credentials by id (from `listCredentials`). False when it is not theirs. */
export async function revokeCredentialById(
  deps: CredentialDeps,
  userId: string,
  id: string,
): Promise<boolean> {
  const mine = (await listCredentials(deps.db, userId)).find((c) => c.id === id);
  if (!mine) return false;
  if (mine.kind === 'personal_token') await deps.revokeToken(mine.workspaceId!, mine.id);
  else await deps.revokeGrant(mine.id);
  return true;
}
