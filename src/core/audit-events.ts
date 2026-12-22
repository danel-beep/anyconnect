import { and, desc, eq, gte, lt, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { auditEvents } from '../db/schema.js';
import { type ActivityRetention, DAY, pruneByRetention } from './activity.js';

/**
 * Kinds of change the panel and the REST API record (`audit_events.kind`). A kind names what
 * changed, never the values: the label is all the log shows. Adding a kind needs its EN/RU text
 * (`app.events.kind.*`), which `test/audit-trail.test.ts` checks.
 */
export const AUDIT_EVENT_KINDS = [
  'signin',
  'security.second_factor',
  'security.sessions',
  'security.vault',
  'settings.change',
  'account.connect',
  'account.change',
  'account.remove',
  'service.change',
  'ai_app.connect',
  'ai_app.change',
  'ai_app.disconnect',
  'rules.change',
  'trigger.change',
  'ai_key.change',
  'billing.change',
  'data.export',
  'team.create',
  'team.join',
  'team.invite',
  'team.invite_revoke',
  'team.member_role',
  'team.member_remove',
  'team.leave',
  'team.share',
  'team.key',
  'team.billing',
  'team.delete',
] as const;

export type AuditEventKind = (typeof AUDIT_EVENT_KINDS)[number];

export interface AuditEventInput {
  workspaceId: string;
  userId: string;
  kind: AuditEventKind;
  via: 'web' | 'api';
  /** Sign-ins only: how the person confirmed it. */
  methods?: readonly string[] | undefined;
}

export type AuditEventRow = typeof auditEvents.$inferSelect;

/**
 * Sign-ins and changes people make in the panel and the REST API: the part of the activity log
 * that is not the AI's (that part is `tool_calls`, see {@link ActivityService}). Kept as long as
 * the workspace keeps its activity log.
 */
export class AuditEventService {
  constructor(private readonly db: Db) {}

  async record(event: AuditEventInput): Promise<void> {
    await this.db.insert(auditEvents).values({
      workspaceId: event.workspaceId,
      userId: event.userId,
      kind: event.kind,
      via: event.via,
      methods: event.methods ? [...new Set(event.methods)] : null,
    });
  }

  /**
   * Newest first: one person's events (everywhere they act), or a workspace's (a team's log),
   * optionally only one person's there. `before` continues after a page's last row.
   */
  list(
    scope: { userId: string } | { workspaceId: string; userId?: string | undefined },
    opts: { limit: number; sinceDays?: number | null; before?: { at: Date; id: number } | undefined },
    now = new Date(),
  ): Promise<AuditEventRow[]> {
    const conditions = [];
    if ('workspaceId' in scope) conditions.push(eq(auditEvents.workspaceId, scope.workspaceId));
    if (scope.userId) conditions.push(eq(auditEvents.userId, scope.userId));
    if (opts.sinceDays)
      conditions.push(gte(auditEvents.createdAt, new Date(now.getTime() - opts.sinceDays * DAY)));
    if (opts.before) {
      const { at, id } = opts.before;
      conditions.push(
        or(lt(auditEvents.createdAt, at), and(eq(auditEvents.createdAt, at), lt(auditEvents.id, id)))!,
      );
    }
    return this.db
      .select()
      .from(auditEvents)
      .where(and(...conditions))
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(opts.limit);
  }

  /** Deletes events older than each workspace keeps its activity log. */
  prune(retention: ActivityRetention, now = new Date()): Promise<{ workspaces: number }> {
    return pruneByRetention(this.db, auditEvents, retention, now);
  }
}
