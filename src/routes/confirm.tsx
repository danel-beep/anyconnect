import { Hono } from 'hono';
import { getDefaultWorkspace } from '../core/identity.js';
import { argumentFields } from '../security/confirmations.js';
import type { PendingCallRow } from '../security/pending-calls.js';
import { RetryBudget, RetryUpdateError } from '../security/telegram.js';
import { ConfirmListPage, ConfirmPage, type PendingCallView } from '../web/confirm-pages.js';
import { csrfToken, verifyCsrf } from '../web/http.js';
import { ErrorPage } from '../web/pages.js';
import type { SessionUser } from '../web/sessions.js';
import { audited, skipped } from './audit-trail.js';
import {
  type AppContext,
  type AppEnv,
  bodyParams,
  currentSession,
  loginUrl,
  secondFactorRedirect,
} from './context.js';
import { renderInApp } from './page-helpers.js';

export const TELEGRAM_SECRET_HEADER = 'x-telegram-bot-api-secret-token';

/** What the confirmation pages show of held-back calls, described together (see `describeAll`). */
export async function pendingCallViews(c: AppContext, rows: PendingCallRow[]): Promise<PendingCallView[]> {
  const described = await c.get('services').confirmations.describeAll(rows, c.get('locale'));
  return rows.map((row, i) => {
    const d = described[i]!;
    return {
      id: row.id,
      status: row.status,
      client: d.client,
      connectorId: row.connectorId,
      service: d.service,
      account: d.accountLabel ?? d.account,
      action: d.action,
      risk: row.risk,
      reason: row.reason ?? undefined,
      fields: argumentFields(d.arguments),
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      executeAt: row.executeAt,
    };
  });
}

/**
 * Confirmation pages (`/confirm`, `/confirm/<id>`) for actions the hub holds back, linking the
 * owner's Telegram chat, and the Telegram bot webhook.
 */
export function confirmRoutes() {
  const app = new Hono<AppEnv>();

  /** The signed-in user and workspace, or where to send the browser first (sign-in, 2FA). */
  const session = async (
    c: AppContext,
    next: string,
  ): Promise<{ redirect: string } | { user: SessionUser; workspace: { id: string } }> => {
    const s = c.get('services');
    const web = await currentSession(c);
    if (!web) return { redirect: loginUrl(next) };
    const gate = await secondFactorRedirect(c, web, next);
    if (gate) return { redirect: gate };
    const workspace = await getDefaultWorkspace(s.db, web.user.id);
    return workspace ? { user: web.user, workspace } : { redirect: '/' };
  };
  const csrfFailed = (c: AppContext) =>
    c.html(<ErrorPage t={c.get('t')} lang={c.get('locale')} message={c.get('t')('error.csrf')} />, 403);

  const renderList = async (c: AppContext, linkUrl?: string) => {
    const s = c.get('services');
    const auth = await session(c, '/confirm');
    if ('redirect' in auth) return c.redirect(auth.redirect, 302);
    const [rows, channels, security] = await Promise.all([
      // The user's own held-back actions, in their personal workspace and in their teams.
      s.pendingCalls.listOpenFor(auth.user.id),
      s.notificationChannels.status(auth.user.id),
      s.admin.security(auth.workspace.id),
    ]);
    const calls = await pendingCallViews(c, rows);
    return renderInApp(
      c,
      auth.user,
      'confirm',
      <ConfirmListPage
        t={c.get('t')}
        lang={c.get('locale')}
        calls={calls}
        csrf={csrfToken(c, { secure: s.config.secureCookies })}
        rule={c.get('t')(`app.rules.confirm.${security.defaultConfirm}` as const)}
        telegram={{
          enabled: s.confirmations.telegramEnabled,
          linked: channels.telegram.linked,
          label: channels.telegram.label,
          ...(linkUrl ? { linkUrl } : {}),
        }}
      />,
    );
  };

  app.get('/confirm', (c) => renderList(c));

  app.get('/confirm/:id', async (c) => {
    const s = c.get('services');
    const id = c.req.param('id');
    const auth = await session(c, `/confirm/${id}`);
    if ('redirect' in auth) return c.redirect(auth.redirect, 302);
    const row = await s.pendingCalls.getForUser(auth.user.id, id);
    return renderInApp(
      c,
      auth.user,
      'confirm',
      <ConfirmPage
        t={c.get('t')}
        lang={c.get('locale')}
        call={(await pendingCallViews(c, [row]))[0]!}
        csrf={csrfToken(c, { secure: s.config.secureCookies })}
      />,
    );
  });

  app.post('/confirm/:id', async (c) => {
    const s = c.get('services');
    const id = c.req.param('id');
    const form = await bodyParams(c);
    if (!verifyCsrf(c, form.csrf, { secure: s.config.secureCookies, publicUrl: s.config.publicUrl }))
      return csrfFailed(c);
    const auth = await session(c, `/confirm/${id}`);
    if ('redirect' in auth) return c.redirect(auth.redirect, 303);
    const row = await s.pendingCalls.getForUser(auth.user.id, id);
    const decision = form.decision;
    if (decision === 'approve' || decision === 'deny' || decision === 'cancel') {
      // Approved in a browser where the vault is open: the run can use it even after a restart.
      if (decision === 'approve') await s.retainVault(row);
      await s.confirmations.decide(id, decision, 'web');
      s.logger.info({ pendingCall: id, decision, userId: auth.user.id }, 'pending call decided');
    }
    return c.redirect(`/confirm/${id}`, 303);
  });

  // --- Telegram -------------------------------------------------------------
  app.post('/telegram/link', async (c) => {
    const s = c.get('services');
    const form = await bodyParams(c);
    if (!verifyCsrf(c, form.csrf, { secure: s.config.secureCookies, publicUrl: s.config.publicUrl }))
      return csrfFailed(c);
    const auth = await session(c, '/confirm');
    if ('redirect' in auth) return c.redirect(auth.redirect, 303);
    if (!s.telegramBot) return c.redirect('/confirm', 303);
    const code = await s.notificationChannels.startTelegramLink(auth.user.id, c.get('locale'));
    const username = await s.telegramBot.getUsername();
    return renderList(c, `https://t.me/${username}?start=${code}`);
  });

  app.post('/telegram/unlink', audited('settings.change'), async (c) => {
    const s = c.get('services');
    const form = await bodyParams(c);
    if (!verifyCsrf(c, form.csrf, { secure: s.config.secureCookies, publicUrl: s.config.publicUrl }))
      return csrfFailed(c);
    const auth = await session(c, '/confirm');
    if ('redirect' in auth) return skipped(c, c.redirect(auth.redirect, 303));
    await s.notificationChannels.unlinkTelegram(auth.user.id);
    return c.redirect('/confirm', 303);
  });

  const retries = new RetryBudget();
  app.post('/telegram/webhook', async (c) => {
    const s = c.get('services');
    const secret = c.req.header(TELEGRAM_SECRET_HEADER) ?? '';
    if (!s.telegramBot || !s.telegramWebhook.acceptsSecret(secret)) return c.body(null, 401);
    const update = await c.req.json().catch(() => undefined);
    try {
      await s.telegramUpdates(update);
    } catch (error) {
      const asked = error instanceof RetryUpdateError;
      const retry = asked && retries.take((update as { update_id?: unknown } | undefined)?.update_id);
      s.ops.errors.capture(asked ? (error.cause ?? error) : error, {
        source: 'telegram',
        context: { path: '/telegram/webhook', retry },
      });
      // Telegram delivers it again later; handlers ask for that only when doing it twice is safe,
      // and an update that keeps failing stops asking (RetryBudget).
      if (retry) return c.body(null, 500);
    }
    // Otherwise 200: a retry would not succeed either.
    return c.body(null, 200);
  });

  return app;
}
