import { Hono } from 'hono';
import { isDatabaseUnavailable } from '../db/errors.js';
import { safeNextPath } from '../web/http.js';
import { LandingPage } from '../web/landing.js';
import { LEGAL_KINDS, legalDoc } from '../web/legal.js';
import { withoutLang } from '../web/seo/urls.js';
import { UseWith } from '../web/seo-pages.js';
import { DocsPage, LegalPage, PricingPage, ServiceDetailPage, ServicesPage } from '../web/site.js';
import { StatusPage } from '../web/status-page.js';
import { supportDoc } from '../web/support.js';
import { trustDoc } from '../web/trust.js';
import { TrustPage } from '../web/trust-page.js';
import type { AppEnv } from './context.js';
import { currentUser } from './context.js';
import { pageCtx, saveLocale } from './page-helpers.js';
import { publicServices, serviceDetail } from './site-data.js';

/**
 * The public website: landing, pricing, services, docs, legal pages (its static files are served
 * by `assetRoutes`). Guides, comparisons, robots.txt, the sitemap and llms.txt live in
 * `seo.tsx`. Everything here works signed out.
 */
export function siteRoutes() {
  const app = new Hono<AppEnv>();

  // Browsers that ask for the classic icon get the SVG one (served by `assetRoutes`).
  app.get('/favicon.ico', (c) => c.redirect('/favicon.svg', 301));

  // --- Status page ---------------------------------------------------------------
  app.get('/status', async (c) => {
    const data = await c.get('services').ops.status.page();
    // The page has to open during a database outage too, when the session cannot be read.
    const user = await currentUser(c).catch((error) => {
      if (isDatabaseUnavailable(error)) return undefined;
      throw error;
    });
    return c.html(<StatusPage ctx={pageCtx(c, user)} data={data} />);
  });

  // For external monitors and embeds: the same data, without internal details.
  app.get('/status.json', async (c) => {
    const data = await c.get('services').ops.status.page({ days: 30 });
    return c.json(
      {
        status: data.updatedAt ? data.overall : 'unknown',
        updatedAt: data.updatedAt?.toISOString() ?? null,
        stale: data.stale,
        components: data.components.map((x) => ({
          id: x.id,
          status: x.status,
          since: x.since.toISOString(),
          uptime30d: x.uptime,
          ...(x.note ? { affected: x.note } : {}),
        })),
        incidents: data.incidents.map((i) => ({
          component: i.component,
          status: i.status,
          startedAt: i.startedAt.toISOString(),
          endedAt: i.endedAt?.toISOString() ?? null,
        })),
      },
      200,
      { 'Cache-Control': 'public, max-age=30', 'Access-Control-Allow-Origin': '*' },
    );
  });

  // --- Language switch --------------------------------------------------------
  app.get('/prefs/lang', async (c) => {
    const to = c.req.query('to');
    if (to === 'ru' || to === 'en') {
      saveLocale(c, to);
      // A language the user chose in Settings follows the quick switch, so the two never disagree.
      const user = await currentUser(c);
      if (user?.locale && user.locale !== to)
        await c.get('services').users.setProfile(user.id, { locale: to });
      // With "automatic", the switch is what the person reads in now: emails and Telegram follow it.
      if (user) await c.get('services').users.rememberWebLocale(user.id, to);
    }
    let next = c.req.query('next');
    if (!next) {
      // Without `next`, go back to the page the switch was on (same origin only).
      const referer = c.req.header('referer');
      try {
        const url = referer ? new URL(referer) : undefined;
        if (url && url.origin === c.get('services').config.publicUrl) next = url.pathname + url.search;
      } catch {
        next = undefined;
      }
    }
    // A page reached as /docs?lang=ru would otherwise keep its language after the switch.
    return c.redirect(withoutLang(safeNextPath(next ?? '/')), 303);
  });

  // --- Pages ------------------------------------------------------------------
  app.get('/', async (c) => {
    const ctx = pageCtx(c, await currentUser(c));
    return c.html(<LandingPage ctx={ctx} services={await publicServices(c)} />);
  });

  app.get('/pricing', async (c) => c.html(<PricingPage ctx={pageCtx(c, await currentUser(c))} />));

  app.get('/services', async (c) =>
    c.html(<ServicesPage ctx={pageCtx(c, await currentUser(c))} services={await publicServices(c)} />),
  );

  app.get('/services/:id', async (c) => {
    const service = await serviceDetail(c, c.req.param('id'));
    if (!service) return c.notFound();
    const ctx = pageCtx(c, await currentUser(c));
    return c.html(
      <ServiceDetailPage
        ctx={ctx}
        service={service}
        useWith={
          service.ready ? (
            <UseWith ctx={ctx} service={service} services={await publicServices(c)} />
          ) : undefined
        }
      />,
    );
  });

  app.get('/docs', async (c) =>
    c.html(
      <DocsPage
        ctx={pageCtx(c, await currentUser(c))}
        services={await publicServices(c)}
        telegram={Boolean(c.get('services').telegramBot)}
      />,
    ),
  );

  app.get('/trust', async (c) => {
    const ctx = pageCtx(c, await currentUser(c));
    return c.html(
      <TrustPage
        ctx={ctx}
        doc={trustDoc(ctx.lang, {
          supportEmail: ctx.supportEmail,
          merchant: c.get('services').billing.provider?.merchant,
          backupRetentionDays: c.get('services').config.backups?.retentionDays,
        })}
      />,
    );
  });

  app.get('/support', async (c) => {
    const ctx = pageCtx(c, await currentUser(c));
    const doc = supportDoc(ctx.lang, { publicUrl: ctx.publicUrl, supportEmail: ctx.supportEmail });
    return c.html(<LegalPage ctx={ctx} doc={doc} path="/support" />);
  });

  for (const kind of LEGAL_KINDS) {
    app.get(`/${kind}`, async (c) => {
      const ctx = pageCtx(c, await currentUser(c));
      const doc = legalDoc(kind, ctx.lang, {
        publicUrl: ctx.publicUrl,
        supportEmail: ctx.supportEmail,
        operator: c.get('services').config.site.legalOperator,
        merchant: c.get('services').billing.provider?.merchant,
        backupRetentionDays: c.get('services').config.backups?.retentionDays,
      });
      return c.html(<LegalPage ctx={ctx} doc={doc} path={`/${kind}`} />);
    });
  }

  return app;
}
