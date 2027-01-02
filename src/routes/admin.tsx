import { Hono } from 'hono';
import { z } from 'zod';
import { RevenueReport } from '../admin/revenue.js';
import type { AdminActor } from '../admin/service.js';
import { DIMENSIONS, type Dimension, type Filter, isDimension } from '../analytics/reports.js';
import { missingPrices } from '../billing/config.js';
import { monthPeriod } from '../billing/period.js';
import { getPlan, METRICS, type Metric, PLANS } from '../billing/plans.js';
import { BillingService } from '../billing/service.js';
import type { AppConfig } from '../config.js';
import { resolveProvider } from '../connectors/oauth/providers.js';
import { type ConnectorDefinition, connectorText, type UiLanguage } from '../connectors/sdk.js';
import { isRecentAuth, isStrongAuth } from '../core/auth-methods.js';
import { AppError } from '../lib/errors.js';
import { IpAllowlist } from '../lib/ip-allowlist.js';
import { upcomingDeadlines } from '../ops/deadlines.js';
import {
  AdminAuditPage,
  AdminErrorsPage,
  AdminOverviewPage,
  AdminSystemPage,
  AdminUserPage,
  AdminUsersPage,
  type OAuthAppView,
  type SystemCheck,
} from '../web/admin.js';
import {
  AdminAnalyticsPage,
  ANALYTICS_TABS,
  type AnalyticsTab,
  type AnalyticsView,
  FUNNEL_BY,
  RANGES,
} from '../web/admin-analytics.js';
import { AdminRevenuePage } from '../web/admin-revenue.js';
import { clientIp } from '../web/http.js';
import { ErrorPage } from '../web/pages.js';
import { type AppContext, type AppEnv, bodyParams, loginUrl } from './context.js';
import {
  type AppAuth,
  csrfFailedPage,
  csrfOk,
  pageCtx,
  requireApp,
  setFlash,
  shellInfo,
  takeFlash,
  uiError,
} from './page-helpers.js';

const DAY = 86_400_000;

type Gate = { ok: AppAuth & { actor: AdminActor } } | { response: Response };

/**
 * The hub owner's admin panel (`/admin/...`). Defence in depth, every request:
 * 1. a signed-in user with the `admin` role (everyone else gets a plain 404: the panel is not advertised);
 * 2. the client IP in ADMIN_ALLOWED_IPS, when set;
 * 3. a second factor set up, and this session signed in with it (amr pwd/fed + otp/rec, or a passkey);
 * 4. that sign-in at most ADMIN_SESSION_HOURS ago (otherwise sign in again);
 * 5. form posts: CSRF token + Origin check and a per-admin rate limit; every change goes to the admin log.
 * Admins never see credentials, tool arguments or results, only counts and metadata.
 */
/**
 * The hub's OAuth apps by provider, for the System page: which services each one opens, whether it
 * is configured and which variables set it. Services that also take an API key work meanwhile.
 */
export function oauthApps(
  connectors: readonly ConnectorDefinition[],
  configured: AppConfig['oauthApps'],
  language: UiLanguage,
): OAuthAppView[] {
  const byProvider = new Map<string, OAuthAppView>();
  for (const connector of connectors) {
    if (!connector.oauth) continue;
    const provider = resolveProvider(connector.oauth);
    const app = byProvider.get(provider.id) ?? {
      provider: provider.id,
      name: provider.name,
      services: [],
      configured: Boolean(configured[provider.id]),
      envVar: `OAUTH_APP_${provider.id.toUpperCase()}`,
      formFallback: true,
    };
    app.services.push(connectorText(connector, language).name);
    app.formFallback &&= Boolean(connector.oauth.optional);
    byProvider.set(provider.id, app);
  }
  return [...byProvider.values()].sort(
    (a, b) => Number(a.configured) - Number(b.configured) || a.name.localeCompare(b.name),
  );
}

export function adminRoutes() {
  const app = new Hono<AppEnv>();
  let allowlist: IpAllowlist | undefined;

  const gate = async (c: AppContext, next: string): Promise<Gate> => {
    const s = c.get('services');
    const notFound = () => ({ response: c.text('Not found', 404) });
    const auth = await requireApp(c, next);
    if ('redirect' in auth) {
      // Signed-out visitors are sent to sign in like on any other page; only a signed-in
      // non-admin learns nothing (404).
      return { response: c.redirect(auth.redirect, 302) };
    }
    if (auth.user.role !== 'admin') return notFound();
    const ip = clientIp(c, s.config.trustProxy);
    allowlist ??= new IpAllowlist(s.config.site.adminAllowedIps);
    if (!allowlist.allows(ip)) {
      s.logger.warn({ userId: auth.user.id, ip }, 'admin panel refused: IP not allowed');
      return notFound();
    }
    if (!(await s.secondFactors.hasAny(auth.user.id))) {
      const t = c.get('t');
      return {
        response: await c.html(
          <ErrorPage
            t={t}
            lang={c.get('locale')}
            title={t('admin.gate.title')}
            message={t('admin.gate.need2fa')}
            back={{ href: `/security?next=${encodeURIComponent(next)}`, label: t('admin.gate.setup') }}
          />,
          403,
        ),
      };
    }
    const fresh = isRecentAuth(auth.session.authenticatedAt, Date.now(), s.config.site.adminSessionMaxAgeMs);
    if (!isStrongAuth(auth.session.amr) || !fresh) {
      return { response: c.redirect(loginUrl(next, { reauth: true }), 302) };
    }
    return { ok: { ...auth, actor: { userId: auth.user.id, email: auth.user.email, ip } } };
  };

  const view =
    (render: (c: AppContext, auth: AppAuth & { actor: AdminActor }) => Promise<Response>) =>
    async (c: AppContext) => {
      const url = new URL(c.req.url);
      const g = await gate(c, url.pathname + url.search);
      if ('response' in g) return g.response;
      return render(c, g.ok);
    };

  /** A form post in the panel: gate, CSRF, rate limit, run, and back to `back` with a note. */
  const adminPost =
    (
      back: (c: AppContext) => string,
      run: (c: AppContext, actor: AdminActor, form: Record<string, string>) => Promise<string | undefined>,
    ) =>
    async (c: AppContext) => {
      const s = c.get('services');
      const to = back(c);
      const form = await bodyParams(c);
      // The gate first: to anyone but an admin the panel does not exist, not even as a CSRF error.
      const g = await gate(c, to);
      if ('response' in g) return g.response;
      if (!csrfOk(c, form)) return csrfFailedPage(c);
      if (!s.rateLimiter.consume(`admin:${g.ok.user.id}`, 60, 60_000).allowed) {
        setFlash(c, 'bad', 'admin.flash.error', { message: c.get('t')('login.rateLimited') });
        return c.redirect(to, 303);
      }
      try {
        const redirect = await run(c, g.ok.actor, form);
        return c.redirect(redirect ?? to, 303);
      } catch (error) {
        if (!(error instanceof AppError) && !(error instanceof z.ZodError)) throw error;
        setFlash(c, 'bad', 'admin.flash.error', { message: uiError(c, error).slice(0, 300) });
        return c.redirect(to, 303);
      }
    };

  /** A change to a user: checks, runs, logs (inside AdminService) and redirects back with a note. */
  const change = (
    run: (
      c: AppContext,
      actor: AdminActor,
      userId: string,
      form: Record<string, string>,
    ) => Promise<string | undefined>,
  ) =>
    adminPost(
      (c) => `/admin/users/${encodeURIComponent(c.req.param('id')!)}`,
      (c, actor, form) => run(c, actor, c.req.param('id')!, form),
    );

  // --- Pages ------------------------------------------------------------------
  app.get(
    '/admin',
    view(async (c, auth) => {
      const s = c.get('services');
      const warnings = (await systemChecks(c, auth.actor.ip)).filter((x) => x.level === 'warn').length;
      const [overview, recent, requests, shell] = await Promise.all([
        s.adminPanel.overview(),
        s.adminPanel.listUsers({ perPage: 6 }),
        s.entitlements.openRequests(20),
        shellInfo(c, auth.workspace.id),
      ]);
      const planRequests = await Promise.all(
        requests.map(async (r) => ({
          userId: r.userId,
          email: (r.userId && (await s.users.get(r.userId))?.email) || '—',
          planId: r.planId,
          interval: r.interval,
          at: r.createdAt,
        })),
      );
      return c.html(
        <AdminOverviewPage
          ctx={pageCtx(c, auth.user)}
          shell={shell}
          view={{
            ...overview,
            planRequests,
            warnings,
            byConnector: overview.byConnector.map((x) => ({
              ...x,
              name: s.connectors.builtin.all().find((d) => d.id === x.connectorId)?.name ?? x.connectorId,
            })),
            recentUsers: recent.items.map((i) => ({
              id: i.user.id,
              email: i.user.email,
              name: i.user.name,
              createdAt: i.user.createdAt,
              planId: i.planId,
            })),
          }}
        />,
      );
    }),
  );

  app.get(
    '/admin/analytics',
    view(async (c, auth) => {
      const s = c.get('services');
      const tab: AnalyticsTab = (ANALYTICS_TABS as readonly string[]).includes(c.req.query('tab') ?? '')
        ? (c.req.query('tab') as AnalyticsTab)
        : 'traffic';
      const days = (RANGES as readonly number[]).includes(Number(c.req.query('days')))
        ? Number(c.req.query('days'))
        : 30;
      const by: Dimension = FUNNEL_BY.find((d) => d === c.req.query('by')) ?? 'source';
      // `f.<dimension>=<value>` narrows every number on the page (a click on a row adds one).
      const filter: Filter = {};
      for (const dim of DIMENSIONS) {
        const value = c.req.query(`f.${dim}`)?.trim();
        if (value && isDimension(dim)) filter[dim] = value.slice(0, 200);
      }
      const now = Date.now();
      const range = {
        from: new Date(now - (days - 1) * DAY).toISOString().slice(0, 10),
        to: new Date(now).toISOString().slice(0, 10),
      };
      const reports = s.analytics.reports;
      const [shell, traffic, funnel, product, plans, retention] = await Promise.all([
        shellInfo(c, auth.workspace.id),
        tab === 'traffic' ? reports.traffic(range, filter) : undefined,
        tab === 'funnel' ? reports.funnel(range, by, filter) : undefined,
        tab === 'product' ? reports.product(range) : undefined,
        tab === 'plans' ? reports.plans(range) : undefined,
        tab === 'retention' ? reports.retention(12, filter) : undefined,
      ]);
      const view: AnalyticsView = {
        tab,
        days,
        range,
        filter,
        by,
        services: Object.fromEntries(
          s.connectors.builtin.all().map((d) => [d.id, connectorText(d, c.get('locale')).name]),
        ),
        ...(traffic ? { traffic } : {}),
        ...(funnel ? { funnel } : {}),
        ...(product ? { product } : {}),
        ...(plans ? { plans } : {}),
        ...(retention ? { retention } : {}),
      };
      return c.html(<AdminAnalyticsPage ctx={pageCtx(c, auth.user)} shell={shell} view={view} />);
    }),
  );

  const ListQuery = z.object({
    q: z.string().max(100).optional(),
    status: z.enum(['active', 'suspended']).optional().catch(undefined),
    role: z.enum(['admin', 'user']).optional().catch(undefined),
    page: z.coerce.number().int().min(1).max(10_000).optional().catch(undefined),
  });

  app.get(
    '/admin/users',
    view(async (c, auth) => {
      const s = c.get('services');
      const query = ListQuery.parse({
        q: c.req.query('q') || undefined,
        status: c.req.query('status') || undefined,
        role: c.req.query('role') || undefined,
        page: c.req.query('page') || undefined,
      });
      const [list, shell] = await Promise.all([
        s.adminPanel.listUsers(query),
        shellInfo(c, auth.workspace.id),
      ]);
      return c.html(
        <AdminUsersPage
          ctx={pageCtx(c, auth.user)}
          shell={shell}
          view={{
            q: query.q ?? '',
            status: query.status ?? '',
            role: query.role ?? '',
            page: list.page,
            pages: list.pages,
            total: list.total,
            items: list.items.map((i) => ({
              id: i.user.id,
              email: i.user.email,
              name: i.user.name,
              role: i.user.role,
              status: i.user.status,
              planId: i.planId,
              accounts: i.accounts,
              actions: i.actionsThisMonth,
              createdAt: i.user.createdAt,
              lastLoginAt: i.user.lastLoginAt,
            })),
          }}
        />,
      );
    }),
  );

  app.get(
    '/admin/users/:id',
    view(async (c, auth) => {
      const s = c.get('services');
      const detail = await s.adminPanel.userDetail(c.req.param('id')!).catch((error) => {
        if (error instanceof AppError && error.status === 404) return undefined;
        throw error;
      });
      if (!detail) return c.text('Not found', 404);
      const shell = await shellInfo(c, auth.workspace.id);
      const { user, summary } = detail;
      const [request, billingEvents] = detail.workspace
        ? await Promise.all([
            s.entitlements.openRequest(detail.workspace.id),
            s.billing.recentEvents({ workspaceId: detail.workspace.id, limit: 10 }),
          ])
        : [undefined, []];
      const now = Date.now();
      const sub = summary?.subscription;
      return c.html(
        <AdminUserPage
          ctx={pageCtx(c, auth.user)}
          shell={shell}
          view={{
            flash: takeFlash(c),
            user: {
              id: user.id,
              email: user.email,
              name: user.name,
              role: user.role,
              status: user.status,
              statusReason: user.statusReason,
              createdAt: user.createdAt,
              lastLoginAt: user.lastLoginAt,
              hasPassword: user.passwordHash !== null,
            },
            self: user.id === auth.user.id,
            identities: detail.identities.map((i) => ({
              provider: i.provider,
              email: i.email,
              lastUsedAt: i.lastUsedAt,
            })),
            secondFactor: detail.secondFactor,
            sessions: detail.sessions,
            apps: detail.apps,
            workspaceId: detail.workspace?.id ?? null,
            plan: {
              id: summary?.plan.id ?? 'free',
              until: sub?.currentPeriodEnd ?? null,
              provider: sub?.provider ?? null,
              note: sub?.note ?? null,
              paid:
                sub && BillingService.isPaidByProvider(sub)
                  ? {
                      provider: sub.provider,
                      status: sub.status,
                      externalId: sub.externalId!,
                      interval: sub.interval,
                      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
                    }
                  : undefined,
            },
            billingEvents: billingEvents.map((e) => ({
              type: e.type,
              outcome: e.outcome,
              detail: e.detail,
              planId: e.planId,
              status: e.status,
              at: e.occurredAt,
            })),
            request: request
              ? { planId: request.planId, interval: request.interval, at: request.createdAt }
              : undefined,
            usage: summary
              ? {
                  actions: summary.used.actions,
                  actionsLimit: summary.limits.actions,
                  accounts: summary.used.accounts,
                  accountsLimit: summary.limits.accounts,
                  resetsAt: summary.period.resetsAt,
                }
              : null,
            limits: summary ? summary.limits : null,
            grants: detail.grants.map((g) => ({
              id: g.id,
              metric: g.metric,
              amount: g.amount,
              reason: g.reason,
              expiresAt: g.expiresAt,
              revokedAt: g.revokedAt,
              createdAt: g.createdAt,
              active: !g.revokedAt && (!g.expiresAt || g.expiresAt.getTime() > now),
            })),
            accounts: detail.accounts.map((a) => ({
              connectorId: a.connectorId,
              label: a.label,
              name: a.name,
              status: a.status,
              enabled: a.enabled,
            })),
            audit: detail.audit.map((a) => ({
              action: a.action,
              actorEmail: a.actorEmail,
              details: (a.details ?? {}) as Record<string, unknown>,
              createdAt: a.createdAt,
            })),
          }}
        />,
      );
    }),
  );

  app.get(
    '/admin/revenue',
    view(async (c, auth) => {
      const s = c.get('services');
      const [report, events, shell] = await Promise.all([
        new RevenueReport(s.db).build(),
        s.billing.recentEvents({ limit: 15 }),
        shellInfo(c, auth.workspace.id),
      ]);
      return c.html(
        <AdminRevenuePage
          ctx={pageCtx(c, auth.user)}
          shell={shell}
          view={{
            ...report,
            provider: s.billing.provider?.name ?? null,
            events: events.map((e) => ({
              type: e.type,
              status: e.status,
              planId: e.planId,
              outcome: e.outcome,
              at: e.createdAt,
            })),
          }}
        />,
      );
    }),
  );

  app.get(
    '/admin/audit',
    view(async (c, auth) => {
      const s = c.get('services');
      const page = z.coerce
        .number()
        .int()
        .min(1)
        .max(10_000)
        .catch(1)
        .parse(c.req.query('page') ?? 1);
      const [log, shell] = await Promise.all([s.adminPanel.audit({ page }), shellInfo(c, auth.workspace.id)]);
      return c.html(
        <AdminAuditPage
          ctx={pageCtx(c, auth.user)}
          shell={shell}
          view={{
            page: log.page,
            pages: log.pages,
            rows: log.rows.map((r) => ({
              action: r.action,
              actorEmail: r.actorEmail,
              targetUserId: r.targetUserId,
              targetEmail: r.targetEmail ?? (r.details as { email?: string } | null)?.email ?? null,
              details: (r.details ?? {}) as Record<string, unknown>,
              ip: r.ip,
              createdAt: r.createdAt,
            })),
          }}
        />,
      );
    }),
  );

  app.get(
    '/admin/system',
    view(async (c, auth) => {
      const s = c.get('services');
      const cfg = s.config;
      const database = await s.database.pool
        .query('select 1')
        .then(() => true)
        .catch(() => false);
      const [shell, health, runs, errors, switches] = await Promise.all([
        shellInfo(c, auth.workspace.id),
        s.ops.health.run({ cacheMs: 2000 }),
        s.ops.jobRuns.list().catch(() => []),
        s.ops.errorStore.summary(new Date(Date.now() - DAY)).catch(() => ({ open: 0, recent: 0 })),
        s.switches.list(),
      ]);
      const serviceNames = new Map(
        s.connectors.builtin.all().map((d) => [d.id, connectorText(d, c.get('locale')).name] as const),
      );
      const byName = new Map(runs.map((r) => [r.name, r]));
      const checks = await systemChecks(c, auth.actor.ip);
      return c.html(
        <AdminSystemPage
          ctx={pageCtx(c, auth.user)}
          shell={shell}
          view={{
            version: s.ops.release,
            env: cfg.env,
            deadlines: upcomingDeadlines(new Date()).map((d) => ({
              id: d.id,
              on: d.on,
              days: d.days,
              source: d.source,
            })),
            health: health.checks.map((h) => ({
              name: h.name,
              status: h.status,
              critical: h.critical,
              detail: h.detail,
              ms: h.ms,
            })),
            jobs: s.jobs.definitionsList.map((j) => {
              const run = byName.get(j.name);
              return {
                name: j.name,
                description: j.description,
                cron: j.cron,
                lastSucceededAt: run?.lastSucceededAt ?? null,
                lastFailedAt: run?.lastFailedAt ?? null,
                lastError: run?.lastError ?? null,
                lastDurationMs: run?.lastDurationMs ?? null,
                consecutiveFailures: run?.consecutiveFailures ?? 0,
                runs: run?.runs ?? 0,
                failures: run?.failures ?? 0,
              };
            }),
            jobsHere: cfg.jobs.enabled,
            errors,
            publicUrl: cfg.publicUrl,
            database,
            checks,
            redirectUri: `${cfg.publicUrl}/connect/callback`,
            apps: oauthApps(s.connectors.builtin.all(), cfg.oauthApps, c.get('locale')),
            switches: switches.map((sw) => ({
              key: sw.key,
              service: sw.connectorId ? (serviceNames.get(sw.connectorId) ?? sw.connectorId) : null,
              action: sw.action,
              mode: sw.mode,
              reason: sw.reason,
              setBy: sw.setBy,
              createdAt: sw.createdAt,
              expiresAt: sw.expiresAt,
            })),
            services: [...serviceNames]
              .map(([id, name]) => ({ id, name }))
              .sort((a, b) => a.name.localeCompare(b.name)),
            flash: takeFlash(c),
          }}
        />,
      );
    }),
  );

  app.get(
    '/admin/errors',
    view(async (c, auth) => {
      const s = c.get('services');
      const status = c.req.query('status') === 'resolved' ? 'resolved' : 'open';
      const [rows, shell] = await Promise.all([
        s.ops.errorStore.list({ status, limit: 100 }),
        shellInfo(c, auth.workspace.id),
      ]);
      return c.html(
        <AdminErrorsPage
          ctx={pageCtx(c, auth.user)}
          shell={shell}
          view={{
            status,
            rows,
            sentry: Boolean(s.config.ops.sentryDsn),
            retentionDays: s.config.ops.errorRetentionDays,
          }}
        />,
      );
    }),
  );

  // --- Changes ------------------------------------------------------------------
  for (const [verb, resolved] of [
    ['resolve', true],
    ['reopen', false],
  ] as const) {
    app.post(
      `/admin/errors/:id/${verb}`,
      adminPost(
        () => (resolved ? '/admin/errors' : '/admin/errors?status=resolved'),
        async (c, actor) => {
          const s = c.get('services');
          const id = c.req.param('id')!;
          if (!(await s.ops.errorStore.setResolved(id, resolved)))
            throw new AppError(404, 'not_found', 'Not found');
          await s.adminPanel.record(actor, resolved ? 'error.resolve' : 'error.reopen', { error: id });
          setFlash(c, 'ok', resolved ? 'admin.flash.errorResolved' : 'admin.flash.errorReopened');
          return undefined;
        },
      ),
    );
  }
  // Emergency switches (docs/OPERATIONS.md, «Аварии»).
  app.post(
    '/admin/switches',
    adminPost(
      () => '/admin/system#switches',
      async (c, actor, form) => {
        const input = z
          .object({
            service: z.string().trim().max(64),
            action: z.string().trim().max(64),
            mode: z.enum(['off', 'read_only']),
            reason: z.string().trim().min(1).max(500),
            hours: z.union([z.literal(''), z.coerce.number().int().min(1).max(720)]),
          })
          .parse({
            service: form.service ?? '',
            action: form.action ?? '',
            mode: form.mode,
            reason: form.reason ?? '',
            hours: form.hours ?? '',
          });
        const s = c.get('services');
        const set = await s.switches.set({
          connectorId: input.service || null,
          action: input.action || null,
          mode: input.mode,
          reason: input.reason,
          setBy: actor.email,
          expiresAt: input.hours ? new Date(Date.now() + input.hours * 3_600_000) : null,
        });
        await s.adminPanel.record(actor, 'switch.set', {
          key: set.key,
          mode: set.mode,
          ...(set.expiresAt ? { until: set.expiresAt.toISOString() } : {}),
        });
        setFlash(c, 'ok', 'admin.flash.switchSet');
        return undefined;
      },
    ),
  );
  app.post(
    '/admin/switches/clear',
    adminPost(
      () => '/admin/system#switches',
      async (c, actor, form) => {
        const key = z.string().min(1).max(140).parse(form.key);
        const s = c.get('services');
        if (!(await s.switches.clear(key))) throw new AppError(404, 'not_found', 'Not found');
        await s.adminPanel.record(actor, 'switch.clear', { key });
        setFlash(c, 'ok', 'admin.flash.switchCleared');
        return undefined;
      },
    ),
  );

  app.post(
    '/admin/users/:id/plan',
    change(async (c, actor, userId, form) => {
      const input = z
        .object({
          plan: z.string().refine((id) => PLANS.some((p) => p.id === id), 'Unknown plan'),
          until: z.union([z.literal(''), z.iso.date()]),
          note: z.string().trim().max(200),
        })
        .parse({ plan: form.plan, until: form.until ?? '', note: form.note ?? '' });
      const periodEnd = input.until ? new Date(`${input.until}T23:59:59Z`) : null;
      if (periodEnd && periodEnd.getTime() <= Date.now())
        throw new AppError(400, 'past_date', 'The end date must be in the future');
      getPlan(input.plan);
      await c
        .get('services')
        .adminPanel.setPlan(actor, userId, { planId: input.plan, periodEnd, note: input.note || undefined });
      setFlash(c, 'ok', 'admin.flash.planSet');
    }),
  );

  app.post(
    '/admin/users/:id/request/decline',
    change(async (c, actor, userId) => {
      await c.get('services').adminPanel.declinePlanRequest(actor, userId);
      setFlash(c, 'ok', 'admin.flash.requestDeclined');
      return undefined;
    }),
  );

  app.post(
    '/admin/users/:id/limits',
    change(async (c, actor, userId, form) => {
      const input = z
        .object({
          metric: z.enum(METRICS as unknown as [Metric, ...Metric[]]),
          unlimited: z.boolean(),
          amount: z.coerce.number().int().min(1).max(100_000_000).optional(),
          duration: z.enum(['month', '30', '90', '365', 'forever']),
          reason: z.string().trim().max(200),
        })
        .parse({
          metric: form.metric,
          unlimited: form.unlimited === '1' || form.unlimited === 'on',
          amount: form.amount ? form.amount : undefined,
          duration: form.duration,
          reason: form.reason ?? '',
        });
      if (!input.unlimited && input.amount === undefined)
        throw new AppError(400, 'amount_required', 'Enter an amount or tick “Unlimited”');
      const now = new Date();
      const expiresAt =
        input.duration === 'forever'
          ? null
          : input.duration === 'month'
            ? monthPeriod(now).resetsAt
            : new Date(now.getTime() + Number(input.duration) * DAY);
      await c.get('services').adminPanel.grantLimit(actor, userId, {
        metric: input.metric,
        amount: input.unlimited ? null : (input.amount ?? null),
        expiresAt,
        reason: input.reason || undefined,
      });
      setFlash(c, 'ok', 'admin.flash.limitGranted');
    }),
  );

  app.post(
    '/admin/users/:id/limits/:grant/revoke',
    change(async (c, actor, userId) => {
      await c.get('services').adminPanel.revokeLimit(actor, userId, c.req.param('grant')!);
      setFlash(c, 'ok', 'admin.flash.limitRevoked');
    }),
  );

  app.post(
    '/admin/users/:id/sign-out',
    change(async (c, actor, userId) => {
      await c.get('services').adminPanel.signOutEverywhere(actor, userId);
      setFlash(c, 'ok', 'admin.flash.signedOut');
    }),
  );

  app.post(
    '/admin/users/:id/suspend',
    change(async (c, actor, userId, form) => {
      const reason = z
        .string()
        .trim()
        .max(200)
        .parse(form.reason ?? '');
      await c.get('services').adminPanel.suspend(actor, userId, reason || undefined);
      setFlash(c, 'ok', 'admin.flash.suspended');
    }),
  );

  app.post(
    '/admin/users/:id/reactivate',
    change(async (c, actor, userId) => {
      await c.get('services').adminPanel.reactivate(actor, userId);
      setFlash(c, 'ok', 'admin.flash.reactivated');
    }),
  );

  app.post(
    '/admin/users/:id/delete',
    change(async (c, actor, userId, form) => {
      await c.get('services').adminPanel.deleteUser(actor, userId, form.email ?? '');
      setFlash(c, 'ok', 'admin.flash.deleted');
      return '/admin/users';
    }),
  );

  return app;
}

/** Payments: the provider, test mode, plans without a price and where its webhooks must go. */
function paymentsCheck(c: AppContext): SystemCheck {
  const s = c.get('services');
  const t = c.get('t');
  const provider = s.billing.provider;
  if (!provider) return { label: t('admin.sys.payments'), level: 'off', detail: t('admin.sys.paymentsOff') };
  const missing = missingPrices(s.config.billing);
  const webhook = `${s.config.publicUrl}/billing/webhook/${provider.id}`;
  const parts = [
    provider.name,
    t('admin.sys.webhook', { url: webhook }),
    ...(missing.length
      ? [t('admin.sys.noPrices', { list: missing.map((m) => m.replace(':', ' / ')).join(', ') })]
      : []),
  ];
  return {
    label: t('admin.sys.payments'),
    // Test mode on the live site, or plans that cannot be bought, are worth a look.
    level: missing.length || (provider.testMode && s.config.isProduction) ? 'warn' : 'ok',
    detail: parts.join(' · '),
  };
}

/**
 * How the hub is set up, line by line, with a level each: `ok`, `warn` (a gap worth fixing on a
 * live site, counted on the overview) or `off` (optional and not used).
 */
async function systemChecks(c: AppContext, actorIp: string | null | undefined): Promise<SystemCheck[]> {
  const s = c.get('services');
  // Personal Telegram accounts log in through the messenger gateway, with this server's API keys.
  const telegram = s.connectors.builtin.all().find((x) => x.id === 'telegram');
  const telegramGap = telegram ? await s.admin.setupGap(telegram) : undefined;
  const cfg = s.config;
  const t = c.get('t');
  const yes = t('admin.sys.on');
  const no = t('admin.sys.off');
  // "Not set" names the variable that turns it on, so the owner knows what to change.
  const off = (envVar: string) => `${no} · ${t('admin.sys.setVar', { name: envVar })}`;
  const hours = Math.round(cfg.site.adminSessionMaxAgeMs / 3_600_000);
  const forwarded = c.req.header('x-forwarded-for');
  return [
    {
      label: t('admin.sys.google'),
      level: cfg.site.google ? 'ok' : 'warn',
      detail: cfg.site.google ? yes : off('LOGIN_GOOGLE_CLIENT_ID'),
    },
    {
      label: t('admin.sys.signups'),
      level: cfg.site.signups === 'open' ? 'ok' : 'off',
      detail: t(cfg.site.signups === 'open' ? 'admin.sys.open' : 'admin.sys.closed'),
    },
    {
      label: t('admin.sys.require2fa'),
      // Optional on a laptop, a real gap on a live site with other users.
      level: cfg.auth.requireSecondFactor ? 'ok' : cfg.env === 'production' ? 'warn' : 'off',
      detail: cfg.auth.requireSecondFactor ? t('admin.sys.yes') : t('admin.sys.no'),
    },
    {
      label: t('admin.sys.allowlist'),
      level: cfg.site.adminAllowedIps.length > 0 ? 'ok' : 'off',
      detail: cfg.site.adminAllowedIps.length
        ? cfg.site.adminAllowedIps.join(', ')
        : off('ADMIN_ALLOWED_IPS'),
    },
    {
      // Lets the owner check the proxy settings (TRUST_PROXY) before relying on the IP allowlist.
      label: t('admin.sys.yourIp'),
      level: 'ok',
      detail: `${actorIp ?? '—'}${forwarded ? ` (X-Forwarded-For: ${forwarded.slice(0, 200)})` : ''}`,
    },
    { label: t('admin.sys.adminSession'), level: 'ok', detail: t('admin.sys.hours', { n: hours }) },
    paymentsCheck(c),
    {
      label: t('admin.sys.errors'),
      level: 'ok',
      detail: cfg.ops.sentryDsn
        ? t('admin.sys.errorsSentry')
        : `${t('admin.sys.errorsBuiltin')} · ${off('SENTRY_DSN')}`,
    },
    {
      label: t('admin.sys.backups'),
      level: cfg.backups ? 'ok' : 'warn',
      detail: cfg.backups
        ? t('admin.sys.backupsOn', {
            bucket: `${cfg.backups.storage.bucket}/${cfg.backups.prefix}`,
            days: cfg.backups.retentionDays,
          })
        : `${t('admin.sys.backupsOff')} · ${off('BACKUP_S3_ENDPOINT')}`,
    },
    {
      label: t('admin.sys.telegram'),
      level: s.telegramBot ? 'ok' : 'off',
      detail: s.telegramBot ? yes : off('TELEGRAM_BOT_TOKEN'),
    },
    {
      label: t('admin.sys.telegramUser'),
      level: telegramGap ? 'warn' : 'ok',
      detail: telegramGap ? off(telegramGap.env.join(' + ') || 'GATEWAY_EMBEDDED') : yes,
    },
    {
      label: t('admin.sys.support'),
      level: cfg.site.supportEmail ? 'ok' : 'warn',
      detail: cfg.site.supportEmail ?? off('SUPPORT_EMAIL'),
    },
    {
      label: t('admin.sys.legalOperator'),
      level: cfg.site.legalOperator ? 'ok' : 'warn',
      detail: cfg.site.legalOperator ?? off('LEGAL_OPERATOR_NAME'),
    },
    {
      label: t('admin.sys.https'),
      // Plain http is expected on a laptop, not on the live site.
      level: cfg.secureCookies ? 'ok' : cfg.env === 'production' ? 'warn' : 'off',
      detail: cfg.secureCookies ? t('admin.sys.yes') : t('admin.sys.httpsOff'),
    },
  ];
}
