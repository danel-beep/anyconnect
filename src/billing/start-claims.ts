import { and, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { canonicalMailbox } from '../core/identity.js';
import type { Db } from '../db/client.js';
import { accounts, startClaims, userIdentities, users, workspaceMembers, workspaces } from '../db/schema.js';
import { hmac } from '../lib/crypto.js';
import { PLANS, type Plan } from './plans.js';

const DAY = 86_400_000;

/**
 * What marks a person in an account identity (`TestResult.identity`): a mailbox, a phone number or
 * an @handle. Anything else (a display name, a host) could belong to many people and is skipped.
 * Plain text; it is hashed before it is stored.
 */
export function personMarker(connectorId: string, identity: string): string | undefined {
  const value = identity.trim();
  if (/^\+[\d\s()-]{6,24}$/.test(value)) {
    const digits = value.replace(/\D/g, '');
    return digits.length >= 6 && digits.length <= 15 ? `phone:${digits}` : undefined;
  }
  if (/^@[\w.]{3,64}$/.test(value)) return `handle:${connectorId}:${value.toLowerCase()}`;
  if (!value.startsWith('@')) {
    const mailbox = canonicalMailbox(value);
    if (mailbox) return `mail:${mailbox}`;
  }
  return undefined;
}

/** How many days the longest start of any plan lasts: past it, where a start begins changes nothing. */
export function startSpanDays(plans: readonly Plan[] = PLANS): number {
  return Math.max(
    0,
    ...plans.map((p) =>
      p.start ? Math.max(p.start.trial.days, ...p.start.steps.map((s) => s.untilDay)) : 0,
    ),
  );
}

/**
 * The free start (trial, then steps down) is once per person, not once per sign-up
 * (docs/BILLING.md, «Старт один на человека»). A person is recognised by what they sign in with
 * (the Google account, the email address) and by the mailboxes and messenger accounts they connect
 * to their own workspace. Each of those is stored only as a keyed hash in `start_claims`, with the
 * earliest start it was seen with, and kept after the account is deleted. A workspace whose person
 * already started once continues that start (`workspaces.started_at` moves back): deleting the
 * account and signing up again, or opening a second account with the same mailbox, does not give a
 * new trial. Nobody loses anything they paid for: only the free start is affected.
 *
 * No IP addresses or devices are used. Which connectors identify a person is the connector's call
 * (`ConnectorDefinition.personalIdentity`): a shared workspace, a bot or an API host is not a person.
 */
export class StartClaims {
  constructor(
    private readonly deps: {
      db: Db;
      /** The hub's `start-claims` data key (survives master-key rotation, see `DataKeys`). */
      key: () => Promise<Buffer>;
      /** Connectors whose account identity names one person. */
      personalConnectors: () => readonly string[];
      now?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /**
   * Records what a person signs in with and moves their workspace's start back if they started
   * before. Called on every sign-in, so people who signed up before claims existed are recorded too.
   */
  async claimUser(userId: string): Promise<void> {
    const [owned] = await this.deps.db
      .select({ id: workspaces.id, email: users.email })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(
        and(
          eq(workspaceMembers.userId, userId),
          eq(workspaceMembers.role, 'owner'),
          eq(workspaces.kind, 'personal'),
        ),
      )
      .limit(1);
    if (!owned) return;
    const logins = await this.deps.db
      .select({ provider: userIdentities.provider, subject: userIdentities.subject })
      .from(userIdentities)
      .where(eq(userIdentities.userId, userId));
    const mailbox = canonicalMailbox(owned.email);
    await this.claim(owned.id, [
      ...(mailbox ? [`mail:${mailbox}`] : []),
      ...logins.map((l) => `login:${l.provider}:${l.subject}`),
    ]);
  }

  /**
   * Claims the person-identifying accounts of workspaces still in their start. Oldest start first,
   * so an earlier start reaches every later workspace sharing a mailbox with it in the same pass.
   * Run every few minutes: an identity becomes known after a connection test, a first call or a
   * messenger session coming online, in any process, and this one pass sees them all.
   */
  async sweep(signal?: AbortSignal): Promise<{ workspaces: number; moved: number }> {
    const connectors = this.deps.personalConnectors();
    if (!connectors.length) return { workspaces: 0, moved: 0 };
    const since = new Date(this.now().getTime() - startSpanDays() * DAY);
    const rows = await this.deps.db
      .select({
        workspaceId: accounts.workspaceId,
        connectorId: accounts.connectorId,
        identity: sql<string>`${accounts.metadata} ->> 'identity'`,
      })
      .from(workspaces)
      .innerJoin(accounts, eq(accounts.workspaceId, workspaces.id))
      .where(
        and(
          eq(workspaces.kind, 'personal'),
          gt(workspaces.startedAt, since),
          inArray(accounts.connectorId, [...connectors]),
          isNotNull(sql`${accounts.metadata} ->> 'identity'`),
        ),
      )
      .orderBy(workspaces.startedAt)
      .limit(20_000);
    const byWorkspace = new Map<string, string[]>();
    for (const row of rows) {
      const marker = personMarker(row.connectorId, row.identity);
      if (!marker) continue;
      const list = byWorkspace.get(row.workspaceId) ?? [];
      list.push(marker);
      byWorkspace.set(row.workspaceId, list);
    }
    let moved = 0;
    for (const [workspaceId, markers] of byWorkspace) {
      if (signal?.aborted) break;
      if (await this.claim(workspaceId, markers)) moved++;
    }
    return { workspaces: byWorkspace.size, moved };
  }

  private async hashes(markers: string[]): Promise<string[]> {
    const key = await this.deps.key();
    return [...new Set(markers.map((m) => hmac(key, m)))];
  }

  /**
   * Records the markers with the workspace's start, or with an earlier start one of them already
   * has, and moves the workspace's start back to it. True when the start moved.
   */
  private async claim(workspaceId: string, markers: string[]): Promise<boolean> {
    if (!markers.length) return false;
    const keys = await this.hashes(markers);
    const db = this.deps.db;
    const [workspace] = await db
      .select({ startedAt: workspaces.startedAt })
      .from(workspaces)
      .where(and(eq(workspaces.id, workspaceId), eq(workspaces.kind, 'personal')))
      .limit(1);
    if (!workspace) return false;
    const known = await db
      .select({ firstAt: startClaims.firstAt })
      .from(startClaims)
      .where(inArray(startClaims.keyHash, keys));
    const start = known.reduce(
      (earliest, row) => (row.firstAt.getTime() < earliest.getTime() ? row.firstAt : earliest),
      workspace.startedAt,
    );
    await db
      .insert(startClaims)
      .values(keys.map((keyHash) => ({ keyHash, firstAt: start })))
      .onConflictDoUpdate({
        target: startClaims.keyHash,
        set: { firstAt: sql`least(${startClaims.firstAt}, excluded.first_at)` },
        setWhere: sql`${startClaims.firstAt} > excluded.first_at`,
      });
    if (start.getTime() >= workspace.startedAt.getTime()) return false;
    const moved = await db
      .update(workspaces)
      .set({ startedAt: start, updatedAt: sql`${workspaces.updatedAt}` })
      .where(and(eq(workspaces.id, workspaceId), gt(workspaces.startedAt, start)))
      .returning({ id: workspaces.id });
    return moved.length > 0;
  }
}
