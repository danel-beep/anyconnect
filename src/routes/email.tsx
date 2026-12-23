import { Hono } from 'hono';
import { EmailPreferencePage, ErrorPage } from '../web/pages.js';
import { type AppContext, type AppEnv, bodyParams } from './context.js';

/**
 * The unsubscribe link of the hub's optional emails (`EmailPreferences`). It works without signing
 * in: the signed token in the link is the permission, for that one person and group only.
 *
 * - GET shows the question (opening a link changes nothing: mail scanners open every link);
 * - POST turns the group off, or back on with `on=1`. A mail app's own "Unsubscribe" button posts
 *   `List-Unsubscribe=One-Click` to the same address (RFC 8058) and gets a plain 200.
 */
export function emailRoutes() {
  const app = new Hono<AppEnv>();

  const invalid = (c: AppContext) =>
    c.html(
      <ErrorPage
        t={c.get('t')}
        lang={c.get('locale')}
        message={c.get('t')('emailPrefs.invalid')}
        back={{ href: '/app/settings#emails', label: c.get('t')('emailPrefs.settings') }}
      />,
      404,
    );

  app.get('/email/unsubscribe', async (c) => {
    const token = c.req.query('t') ?? '';
    const target = await c.get('services').emailPreferences.read(token);
    if (!target) return invalid(c);
    return c.html(
      <EmailPreferencePage
        t={c.get('t')}
        lang={c.get('locale')}
        token={token}
        group={target.group}
        state="ask"
      />,
    );
  });

  app.post('/email/unsubscribe', async (c) => {
    const s = c.get('services');
    const token = c.req.query('t') ?? '';
    const target = await s.emailPreferences.read(token);
    if (!target) return invalid(c);
    const form = await bodyParams(c);
    const on = form.on === '1';
    if (!(await s.emailPreferences.set(target.userId, target.group, on))) return invalid(c);
    if (form['List-Unsubscribe'] === 'One-Click') return c.text('OK');
    return c.html(
      <EmailPreferencePage
        t={c.get('t')}
        lang={c.get('locale')}
        token={token}
        group={target.group}
        state={on ? 'on' : 'off'}
      />,
    );
  });

  return app;
}
