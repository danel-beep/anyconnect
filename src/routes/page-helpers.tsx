import type { Child } from 'hono/jsx';
import { z } from 'zod';
import type { StartPhase } from '../billing/start.js';
import { actionText } from '../connectors/sdk.js';
import type { AuditEventRow } from '../core/audit-events.js';
import { getDefaultWorkspace } from '../core/identity.js';
import type { toolCalls } from '../db/schema.js';
import { SETUP_CONNECTOR } from '../hub/setup-tools.js';
import { AppError } from '../lib/errors.js';
import { fromAcceptLanguage } from '../lib/locale.js';
import { routePath } from '../ops/request-log.js';
import {
  type AppSection,
  AppShell,
  type CallView,
  CONNECTION_BACK,
  type EventView,
  type ShellInfo,
  type UsageView,
} from '../web/app.js';
import { errorMessage } from '../web/error-texts.js';
import { type Frame, PageFrame } from '../web/frame.js';
import { clearCookie, csrfToken, readCookie, setSecureCookie, verifyCsrf } from '../web/http.js';
import type { Key, Locale } from '../web/i18n.js';
import type { PageCtx } from '../web/page-context.js';
import { ErrorPage } from '../web/pages.js';
import { LANG_PARAM, parseLocale } from '../web/seo/urls.js';
import type { SessionUser, WebSession } from '../web/sessions.js';
import { auditIn, skipAudit } from './audit-trail.js';
import {
  type AppContext,
  bodyParams,
  currentSession,
  currentUser,
  loginUrl,
  secondFactorRedirect,
} from './context.js';

/** Remembers the chosen interface language (set by the RU/EN switch and the profile form). */
export const LANG_COOKIE = 'ac_lang';
const FLASH_COOKIE = 'ac_flash';

export const cookieOpts = (c: AppContext) => ({ secure: c.get('services').config.secureCookies });

/** The language picked by the switch or saved in settings, if any (otherwise `DEFAULT_LOCALE`). */
export function savedLocale(c: AppContext): Locale | undefined {
  const value = readCookie(c, LANG_COOKIE, cookieOpts(c));
  return value === 'ru' || value === 'en' ? value : undefined;
}

/**
 * The language a request asks for, strongest first: `?lang=` (search engines, shared links, links
 * the AI hands out), the RU/EN switch or Settings (cookie), the browser's `Accept-Language`.
 * Undefined when nothing says (the page is then in `DEFAULT_LOCALE`).
 */
export function requestLocale(c: AppContext): Locale | undefined {
  return (
    parseLocale(c.req.query(LANG_PARAM)) ??
    savedLocale(c) ??
    fromAcceptLanguage(c.req.header('accept-language'))
  );
}

export function saveLocale(c: AppContext, locale: Locale | null): void {
  if (!locale) clearCookie(c, LANG_COOKIE, cookieOpts(c));
  else setSecureCookie(c, LANG_COOKIE, locale, { ...cookieOpts(c), maxAge: 60 * 60 * 24 * 365 });
}

/** What every page needs about the request (language, user, hub features, CSRF token). */
export function pageCtx(c: AppContext, user?: SessionUser): PageCtx {
  const s = c.get('services');
  const url = new URL(c.req.url);
  return {
    t: c.get('t'),
    lang: c.get('locale'),
    path: url.pathname + url.search,
    publicUrl: s.config.publicUrl,
    mcpUrl: s.config.mcpUrl,
    user: user ? { email: user.email, name: user.name, isAdmin: user.role === 'admin' } : undefined,
    google: s.externalLogin.get('google') !== undefined,
    signupsOpen: s.config.site.signups === 'open',
    supportEmail: s.config.site.supportEmail,
    verification: s.config.site.verification,
    billing: s.billing.enabled,
    csrf: csrfToken(c, cookieOpts(c)),
  };
}

export interface AppAuth {
  session: WebSession & { token: string };
  user: SessionUser;
  workspace: { id: string; name: string };
}

/**
 * The signed-in user with their workspace, or where the browser has to go first (sign-in,
 * second-factor setup or re-confirmation when the hub requires 2FA).
 */
export async function requireApp(c: AppContext, next: string): Promise<AppAuth | { redirect: string }> {
  const s = c.get('services');
  const session = await currentSession(c);
  if (!session) return { redirect: loginUrl(next) };
  const gate = await secondFactorRedirect(c, session, next);
  if (gate) return { redirect: gate };
  const workspace = await getDefaultWorkspace(s.db, session.user.id);
  if (!workspace) return { redirect: '/login' };
  return { session, user: session.user, workspace: { id: workspace.id, name: workspace.name } };
}

/** Sidebar data: the plan name, calls waiting for a confirmation and accounts that need a fix. */
export async function shellInfo(c: AppContext, workspaceId: string): Promise<ShellInfo> {
  const s = c.get('services');
  const user = await currentUser(c);
  const [subscription, pendingConfirmations, accounts, planRequests, vault] = await Promise.all([
    s.entitlements.subscription(workspaceId),
    // The user's own held-back actions, in teams too (what `/confirm` lists).
    s.pendingCalls.countAwaiting(user ? { userId: user.id } : { workspaceId }),
    s.accounts.attention(workspaceId),
    user?.role === 'admin' ? s.entitlements.countOpenRequests() : undefined,
    user ? vaultShell(c, user.id) : undefined,
  ]);
  return {
    planId: s.entitlements.planFor(subscription).id,
    pendingConfirmations,
    brokenAccounts: accounts.broken,
    planRequests,
    vault: vault && {
      ...vault,
      locked: vault.locked && accounts.sealed,
    },
  };
}

async function vaultShell(c: AppContext, userId: string): Promise<NonNullable<ShellInfo['vault']>> {
  const s = c.get('services');
  const open = (await s.vaultScopes.prepare()) !== undefined;
  if (!open) return { locked: true, requests: 0 };
  const requests = await s.vaultLinks.requests(userId);
  // Name the AI app when one asks: "Claude asks…" is clearer than a count.
  const app = requests.find((r) => r.kind !== 'device');
  return { locked: false, requests: requests.length, ...(app?.label ? { app: app.label } : {}) };
}

/**
 * Renders a stand-alone page (security, confirmations) inside the dashboard layout. Works for any
 * signed-in user, including one who still has to set up the second factor.
 */
export async function renderInApp(
  c: AppContext,
  user: SessionUser,
  section: AppSection,
  page: Child,
  status: 200 | 400 | 403 | 429 = 200,
) {
  const workspace = await getDefaultWorkspace(c.get('services').db, user.id);
  if (!workspace) return c.html(<PageFrame.Provider value={null}>{page}</PageFrame.Provider>, status);
  const ctx = pageCtx(c, user);
  const shell = await shellInfo(c, workspace.id);
  const frame: Frame = ({ title, passkeys, refreshSeconds, children }) => (
    <AppShell
      ctx={ctx}
      shell={shell}
      section={section}
      title={title}
      passkeys={passkeys}
      {...(refreshSeconds ? { refreshSeconds } : {})}
    >
      {children}
    </AppShell>
  );
  return c.html(<PageFrame.Provider value={frame}>{page}</PageFrame.Provider>, status);
}

// --- Flash messages ------------------------------------------------------------
// A one-time note shown after a form post and redirect ("Account renamed"). Only keys from the
// dictionary are accepted, and values are plain text (rendered escaped).

export type FlashKind = 'ok' | 'bad';
const FlashCookie = z.object({
  kind: z.enum(['ok', 'bad']),
  key: z.string().max(100),
  vars: z.record(z.string(), z.string().max(500)).optional(),
});

export function setFlash(c: AppContext, kind: FlashKind, key: Key, vars?: Record<string, string>): void {
  // A form that comes back with an error note changed nothing: it is not an activity log entry.
  if (kind === 'bad') skipAudit(c);
  const value = Buffer.from(JSON.stringify({ kind, key, ...(vars ? { vars } : {}) })).toString('base64url');
  setSecureCookie(c, FLASH_COOKIE, value, { ...cookieOpts(c), maxAge: 120 });
}

export function takeFlash(c: AppContext): { kind: FlashKind; text: string } | undefined {
  const raw = readCookie(c, FLASH_COOKIE, cookieOpts(c));
  if (!raw) return undefined;
  clearCookie(c, FLASH_COOKIE, cookieOpts(c));
  try {
    const parsed = FlashCookie.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    const text = c.get('t')(parsed.key as Key, parsed.vars);
    return text === undefined ? undefined : { kind: parsed.kind, text };
  } catch {
    return undefined;
  }
}

/** The start in force on a plan (a free trial or a step down), as the pages show it. */
export const phaseView = (phase: StartPhase | undefined): UsageView['phase'] =>
  phase ? { kind: phase.kind, asPlan: phase.asPlan, until: phase.until } : undefined;

// --- Forms ---------------------------------------------------------------------

export function csrfOk(c: AppContext, form: Record<string, string>): boolean {
  const s = c.get('services');
  return verifyCsrf(c, form.csrf, { ...cookieOpts(c), publicUrl: s.config.publicUrl });
}

export function csrfFailedPage(c: AppContext) {
  return c.html(<ErrorPage t={c.get('t')} lang={c.get('locale')} message={c.get('t')('error.csrf')} />, 403);
}

// --- Dashboard pages and form actions ----------------------------------------------

/**
 * Where a page about one thing (a trigger, a profile) sends the user when that thing is gone (deleted in
 * another window, by a teammate or the AI app), and the note it shows there.
 */
export interface GoneTo {
  to: string;
  flash: Key;
  /** 'ok' when being gone is what the user asked for anyway (deleting it twice). */
  kind?: FlashKind;
}

const isNotFound = (error: unknown): boolean => error instanceof AppError && error.code === 'not_found';

/**
 * Runs a GET page for the signed-in user. With `gone`, a page whose subject no longer exists sends the
 * user to the list with a note instead of an error page; a live refresh of it (site.js) gets 410, so an
 * open form says it was deleted.
 */
export const appPage =
  (path: string, render: (c: AppContext, auth: AppAuth) => Promise<Response>, gone?: GoneTo) =>
  async (c: AppContext) => {
    const auth = await requireApp(c, new URL(c.req.url).pathname + new URL(c.req.url).search || path);
    if ('redirect' in auth) return c.redirect(auth.redirect, 302);
    try {
      return await render(c, auth);
    } catch (error) {
      if (!gone || !isNotFound(error)) throw error;
      if (c.req.header('x-live-update')) return c.body(null, 410);
      setFlash(c, 'bad', gone.flash);
      return c.redirect(gone.to, 302);
    }
  };

/** Error text for a failed form action: our own messages are user-safe, others are not shown. */
export const errorText = (c: AppContext, error: unknown): string =>
  error instanceof AppError ? uiError(c, error) : c.get('t')('error.internal');

/** Runs a form post: CSRF, session, then the action; errors come back as a flash note. */
export const appAction =
  (
    /** Where to go afterwards: a fixed page, or one picked from the posted form or the request. */
    to: string | ((form: Record<string, string>, c: AppContext) => string),
    run: (c: AppContext, auth: AppAuth, form: Record<string, string>) => Promise<Response | undefined>,
    /** A form about one thing that is gone: back to the list with this note (see {@link appPage}). */
    gone?: GoneTo,
  ) =>
  async (c: AppContext) => {
    const form = await bodyParams(c);
    const back = typeof to === 'string' ? to : to(form, c);
    if (!csrfOk(c, form)) {
      skipAudit(c);
      return csrfFailedPage(c);
    }
    const auth = await requireApp(c, back);
    if ('redirect' in auth) {
      skipAudit(c);
      return c.redirect(auth.redirect, 303);
    }
    // Changes are made in the person's own workspace unless the route names a team (`auditIn`).
    auditIn(c, auth.workspace.id);
    try {
      const response = await run(c, auth, form);
      if (response) return response;
    } catch (error) {
      if (error instanceof z.ZodError) {
        setFlash(c, 'bad', 'app.flash.invalid');
        return c.redirect(back, 303);
      }
      if (gone && isNotFound(error)) {
        skipAudit(c);
        setFlash(c, gone.kind ?? 'bad', gone.flash);
        return c.redirect(gone.to, 303);
      }
      if (error instanceof AppError) {
        setFlash(c, 'bad', 'app.flash.error', { message: errorText(c, error).slice(0, 400) });
      } else {
        // Not ours to explain: tracked as an error, and the user gets the reference to quote.
        const ref = c.get('services').ops.errors.capture(error, {
          source: 'http',
          context: { method: c.req.method, path: routePath(c.req.path), action: 'dashboard' },
        });
        const t = c.get('t');
        setFlash(c, 'bad', 'app.flash.error', {
          message: `${t('error.internal')} ${t('error.reference', { ref })}`,
        });
      }
    }
    return c.redirect(back, 303);
  };

/**
 * Where revoking one sign-in or token goes back to: the profile's or AI app's page it was on, else
 * the AI apps page.
 */
export const connectionBack = (form: Record<string, string>): string =>
  CONNECTION_BACK.test(form.back ?? '') ? form.back! : '/app/apps';

/** A user-facing text for an error from a form action, in the page language. */
export function uiError(c: AppContext, error: AppError | z.ZodError): string {
  const t = c.get('t');
  if (error instanceof z.ZodError) return t('app.flash.invalid');
  return errorMessage(t, error);
}

type ToolCallRow = typeof toolCalls.$inferSelect;

/** `?before=<ISO time>~<id>` style cursors of the logs (keyset paging); undefined when malformed. */
export function logCursor(value: string | undefined): { at: Date; id: number } | undefined {
  const cursor = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)~(\d{1,18})$/.exec(value ?? '');
  return cursor && !Number.isNaN(Date.parse(cursor[1]!))
    ? { at: new Date(cursor[1]!), id: Number(cursor[2]) }
    : undefined;
}

/** The cursor that continues a log after this row. */
export const cursorAfter = (row: { createdAt: Date; id: number }) =>
  `${row.createdAt.toISOString()}~${row.id}`;

/**
 * Sign-ins and changes as the log shows them. `own`: the person's own workspace (no place shown);
 * `teams`: names of the teams they are in; `people`: names for a team's log of its members.
 */
export function eventViews(
  c: AppContext,
  rows: AuditEventRow[],
  where: { own?: string; teams?: Map<string, string>; people?: Map<string, string> },
): EventView[] {
  const t = c.get('t');
  return rows.map((r) => ({
    kind: r.kind,
    createdAt: r.createdAt,
    via: r.via,
    methods: r.methods ?? [],
    team:
      where.own === undefined || r.workspaceId === where.own
        ? undefined
        : (where.teams?.get(r.workspaceId) ?? t('app.events.leftTeam')),
    who: where.people?.get(r.userId),
  }));
}

/** Activity log rows as the dashboard shows them: the app or token, the action and account in words. */
export async function callViews(
  c: AppContext,
  workspaceId: string,
  rows: ToolCallRow[],
): Promise<CallView[]> {
  const s = c.get('services');
  const clients = new Map((await s.aiClients.list(workspaceId)).map((x) => [x.id, x.name]));
  const grants = new Map(
    (await s.oauth.listGrants(workspaceId)).map((g) => [g.clientId, g.clientName ?? g.clientId]),
  );
  const tokens = new Map((await s.apiTokens.list(workspaceId)).map((x) => [x.id, x.name]));
  const t = c.get('t');
  const clientOf = (r: ToolCallRow): string | null => {
    if (r.principalType === 'session') return t('app.call.dashboard');
    if (r.clientId) return grants.get(r.clientId) ?? clients.get(r.clientId) ?? null;
    if (r.principalType === 'api_token' && r.principalId) return tokens.get(r.principalId) ?? null;
    return null;
  };
  const [connectors, accounts] = await Promise.all([
    s.connectors.list(workspaceId),
    s.accounts.list(workspaceId),
  ]);
  // The hub's own setup tools (`manyplug_*`) have titles too.
  const connectorById = new Map([...connectors, SETUP_CONNECTOR].map((x) => [x.id, x]));
  const labels = new Map(accounts.map((a) => [a.id, a.label]));
  const titleOf = (r: ToolCallRow): string => {
    const connector = r.connectorId ? connectorById.get(r.connectorId) : undefined;
    const action = connector?.actions.find((a) => a.name === r.action);
    if (connector && action) return actionText(connector, action, c.get('locale')).title;
    // An action the service no longer has (or a custom server's tool): its name, readable.
    const prefix = `${r.connectorId ?? ''}_`;
    const name = r.action ?? (r.toolName.startsWith(prefix) ? r.toolName.slice(prefix.length) : r.toolName);
    const words = name.replace(/[_-]+/g, ' ').trim();
    return words ? words[0]!.toUpperCase() + words.slice(1) : r.toolName;
  };
  return rows.map((r) => ({
    toolName: r.toolName,
    connectorId: r.connectorId ?? '',
    status: r.status,
    outcome: r.outcome,
    createdAt: r.createdAt,
    durationMs: r.durationMs,
    client: clientOf(r),
    title: titleOf(r),
    account: r.accountId ? (labels.get(r.accountId) ?? null) : null,
    error: r.status === 'error' ? r.errorMessage : null,
  }));
}
