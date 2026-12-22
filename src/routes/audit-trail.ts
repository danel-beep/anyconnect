import type { MiddlewareHandler } from 'hono';
import type { AuditEventKind } from '../core/audit-events.js';
import type { AppContext, AppEnv } from './context.js';

/**
 * The panel's and the REST API's part of the activity log: sign-ins and changes people make
 * themselves (the AI's actions are logged by the hub, `tool_calls`).
 *
 * Every route that changes something declares what it changes, next to the route:
 *
 *     app.post('/app/tokens', audited('ai_app.connect'), action(...))
 *
 * and the change is logged once, after the request succeeded: a status under 400, no error note
 * for the page (`setFlash(c, 'bad', ...)` marks the request failed) and no `skipAudit(c)` from a
 * route that did nothing (a cancelled form, an answer "no"). Only the kind is stored, never what
 * was sent. `test/audit-trail.test.ts` fails on a route that changes something and declares
 * neither `audited(...)` nor a reason in its `NOT_AUDITED` list.
 */

const declared = new WeakSet<object>();

/** Logs the request as `kind` when it succeeds (see the module comment). */
export function audited(kind: AuditEventKind): MiddlewareHandler<AppEnv> {
  const middleware: MiddlewareHandler<AppEnv> = async (c, next) => {
    await next();
    if (c.error || c.res.status >= 400 || c.get('auditSkip')) return;
    await record(c, kind);
  };
  declared.add(middleware);
  return middleware;
}

/** For the route test: the handler is an `audited(...)` middleware. */
export const isAudited = (handler: unknown): boolean =>
  typeof handler === 'function' && declared.has(handler);

/** This request changed nothing after all (or failed without throwing): it is not logged. */
export function skipAudit(c: AppContext): void {
  c.set('auditSkip', true);
}

/** `skipAudit` and answer with `response`. */
export function skipped(c: AppContext, response: Response): Response {
  skipAudit(c);
  return response;
}

/**
 * Where the change happened when it is not the person's own workspace: a team. A route that
 * deletes the team sets the person's own workspace back (the team's log goes with it).
 */
export function auditIn(c: AppContext, workspaceId: string): void {
  c.set('auditWorkspace', workspaceId);
}

async function record(c: AppContext, kind: AuditEventKind): Promise<void> {
  const s = c.get('services');
  const principal = c.get('principal');
  const session = c.get('webSession');
  const actor = principal
    ? { userId: principal.userId, workspaceId: principal.workspaceId, via: 'api' as const }
    : session
      ? {
          userId: session.user.id,
          workspaceId: c.get('auditWorkspace') ?? (await s.users.personalWorkspace(session.user.id))?.id,
          via: 'web' as const,
        }
      : undefined;
  if (!actor?.workspaceId) return;
  try {
    await s.auditEvents.record({ ...actor, workspaceId: actor.workspaceId, kind });
  } catch (error) {
    // The change is made; a missing log line must not turn it into an error page.
    s.ops.errors.capture(error, { source: 'http', context: { action: 'audit', kind } });
  }
}
