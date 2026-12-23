import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUDIT_EVENT_KINDS } from '../src/core/audit-events.js';
import { createUser } from '../src/core/identity.js';
import { auditEvents, users } from '../src/db/schema.js';
import { isAudited } from '../src/routes/audit-trail.js';
import { type Key, translator } from '../src/web/i18n.js';
import { ADMIN, resetDatabase, startTestHub, TestBrowser, type TestHub } from './helpers.js';

/**
 * Routes that change something but are not an entry of their own in the activity log, and why.
 * A new route that changes something either declares `audited(kind)` or goes here with a reason.
 */
const NOT_AUDITED: Record<string, string> = {
  'POST /login': 'the sign-in is logged where its session is made (login.tsx)',
  'POST /login/verify': 'same: second step of a sign-in',
  'POST /login/passkey': 'same: sign-in with a passkey',
  'POST /login/passkey/options': 'only prepares a passkey sign-in',
  'POST /login/email': 'only sends a sign-in link',
  'POST /login/email/confirm': 'same: the sign-in is logged with its session',
  'POST /email/unsubscribe': 'from a link in an email, without signing in: no session to log it under',
  'POST /logout': 'ends the browser session; nothing in the account changes',
  'POST /oauth/register': 'an AI app registering itself (no person, nothing of theirs changes)',
  'POST /oauth/token': 'an AI app exchanging or refreshing its tokens',
  'POST /oauth/revoke': 'an AI app giving up its own token',
  'POST /security/totp/setup': 'only starts setting up the authenticator; it is logged once confirmed',
  'POST /security/passkeys/options': 'only prepares adding a passkey',
  'POST /security/vault/ask': 'this browser asks another one for the vault; the answer is logged',
  'POST /telegram/link': 'only makes a link code; the chat is linked in Telegram',
  'POST /telegram/webhook': 'Telegram’s own calls',
  'POST /confirm/:id': 'the decision is the AI action’s own log entry (declined or confirmed run)',
  'POST /api/v1/pending-calls/:id/:decision{approve|deny|cancel}': 'same as /confirm/:id',
  'POST /connect/messenger/:accountId': 'a step of signing an account in; the account was added at /connect',
  'POST /connect/messenger/:accountId/login/:loginId': 'same',
  'POST /connect/messenger/:accountId/login/:loginId/cancel': 'same',
  'POST /connect/telegram/link/:linkId/cancel': 'stops a quick connect before anything was added',
  'POST /app/billing/checkout': 'opens the payment page; the plan changes when the payment arrives',
  'POST /app/billing/portal': 'opens the payment provider’s page',
  'POST /billing/webhook/:provider': 'the payment provider’s own calls',
  'POST /billing/test/checkout': 'test payments, off in production',
  'POST /billing/test/portal': 'test payments, off in production',
  'POST /app/settings/delete': 'deletes the profile and its log with it',
  'POST /app/accounts/:id/test': 'checks the connection; changes nothing',
  'POST /api/v1/accounts/:id/test': 'checks the connection; changes nothing',
  'POST /api/v1/connect': 'only starts connecting; the account is logged when it is added',
  'POST /api/v1/tools/:name/call': 'a tool call: logged as an AI action (tool_calls)',
  'POST /mcp': 'AI actions are logged by the hub (tool_calls)',
  'DELETE /mcp': 'ends an MCP session',
  'POST /hooks/messenger/:accountId': 'a messenger’s own calls (new messages)',
};

describe('activity log of sign-ins and changes', () => {
  let hub: TestHub;
  const browser = () => new TestBrowser(hub.baseUrl);
  let admin: TestBrowser;
  let adminId: string;

  const events = (userId: string) =>
    hub.services.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.userId, userId))
      .orderBy(asc(auditEvents.id));
  const csrfOf = async (who: TestBrowser, page = '/app/settings') =>
    TestBrowser.hiddenInputs(await (await who.request(page)).text()).csrf!;

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({ seed: false });
    admin = browser();
    expect((await admin.login()).status).toBe(303);
    adminId = (await hub.services.db.query.users.findFirst({ where: eq(users.email, ADMIN.email) }))!.id;
  });

  afterAll(async () => {
    await hub?.close();
  });

  it('declares, for every route that changes something, what it logs or why it logs nothing', () => {
    const routes = hub.app.routes;
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const route of routes) {
      if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(route.method)) continue;
      const key = `${route.method} ${route.path}`;
      if (seen.has(key) || route.path.startsWith('/admin')) continue; // admin: admin_audit_log
      seen.add(key);
      const declared = routes.some(
        (r) => r.method === route.method && r.path === route.path && isAudited(r.handler),
      );
      if (!declared && !NOT_AUDITED[key]) missing.push(key);
      if (declared && NOT_AUDITED[key]) missing.push(`${key} (audited and listed as not audited)`);
    }
    expect(missing).toEqual([]);
  });

  it('lets nothing in the panel, the API or the chat edit or delete log entries', () => {
    // Only the retention job deletes entries (`pruneByRetention`, by age) and moving an account to
    // another workspace takes its entries along; nothing else writes to a log after the fact.
    const allowed = new Set(['src/core/accounts.ts:update(toolCalls)']);
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name)) {
          const text = readFileSync(path, 'utf8');
          for (const m of text.matchAll(/\.(update|delete)\((toolCalls|auditEvents|adminAuditLog)\)/g))
            if (!allowed.has(`${path}:${m[1]}(${m[2]})`)) found.push(`${path}: ${m[0]}`);
          for (const m of text.matchAll(
            /(update|delete from)\s+(tool_calls|audit_events|admin_audit_log)\b/gi,
          ))
            found.push(`${path}: ${m[0]}`);
        }
      }
    };
    walk('src');
    expect(found).toEqual([]);
  });

  it('has a label for every kind in both languages', () => {
    for (const locale of ['en', 'ru'] as const) {
      const t = translator(locale);
      for (const kind of AUDIT_EVENT_KINDS) {
        const key = `app.events.kind.${kind}`;
        expect(t(key as Key), `${locale} ${key}`).not.toBe(key);
      }
    }
  });

  it('logs a sign-in once, with how it was confirmed and nothing about the browser', async () => {
    const rows = (await events(adminId)).filter((r) => r.kind === 'signin');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ via: 'web', methods: ['pwd'] });
    expect(Object.keys(rows[0]!).sort()).toEqual([
      'createdAt',
      'id',
      'kind',
      'methods',
      'userId',
      'via',
      'workspaceId',
    ]);
  });

  it('logs a saved setting once and a refused form not at all', async () => {
    const before = (await events(adminId)).length;
    const saved = await admin.request('/app/settings/profile', {
      form: { csrf: await csrfOf(admin), name: 'Secret Name', locale: 'en' },
    });
    expect(saved.status).toBe(303);
    // Bad CSRF, and an invalid form that comes back with an error note.
    await admin.request('/app/settings/profile', { form: { csrf: 'nope', name: 'x', locale: 'en' } });
    await admin.request('/app/settings/profile', {
      form: { csrf: await csrfOf(admin), name: 'x', locale: 'klingon' },
    });
    const rows = (await events(adminId)).slice(before);
    expect(rows.map((r) => r.kind)).toEqual(['settings.change']);
    // Only the kind: the name typed is nowhere in the log.
    expect(JSON.stringify(rows)).not.toContain('Secret Name');
  });

  it('logs API changes as made through the API, in the token’s workspace', async () => {
    const created = await hub.services.apiTokens.create({
      workspaceId: (await hub.services.users.personalWorkspace(adminId))!.id,
      userId: adminId,
      name: 'cli',
      scopes: ['api'],
    });
    const before = (await events(adminId)).length;
    const response = await fetch(`${hub.baseUrl}/api/v1/workspace`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${created.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ settings: {} }),
    });
    expect(response.status).toBeLessThan(400);
    const rows = (await events(adminId)).slice(before);
    expect(rows.map((r) => [r.kind, r.via])).toEqual([['settings.change', 'api']]);
  });

  it('logs team changes in the team, where its admins read them, and shows who did what', async () => {
    await createUser(hub.services.db, {
      email: 'bob@example.com',
      password: 'bob-correct-horse-battery',
      name: 'Bob Stone',
    });
    const team = await hub.services.teams.create({ id: adminId, email: ADMIN.email, name: 'Ann' }, 'Acme');
    const invited = await admin.request(`/app/team/${team.slug}/invite`, {
      form: { csrf: await csrfOf(admin, `/app/team/${team.slug}`), email: 'bob@example.com', role: 'member' },
    });
    expect(invited.status).toBeLessThan(400);
    const inTeam = await hub.services.auditEvents.list({ workspaceId: team.id }, { limit: 10 });
    expect(inTeam.map((r) => [r.kind, r.userId])).toEqual([['team.invite', adminId]]);
    // The team's page lists it with the person's name; the email typed is not stored.
    const page = await (await admin.request(`/app/team/${team.slug}/activity`)).text();
    expect(page).toContain('Invited someone');
    expect(JSON.stringify(inTeam)).not.toContain('bob@example.com');
  });
});
