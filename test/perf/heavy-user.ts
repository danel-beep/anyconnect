import { ADMIN, type TestHub } from '../helpers.js';

/**
 * A heavy user, built through the hub's own services so every page can read what it shows: dozens of
 * accounts with long names, triggers with their events, months of calls, a team of twenty, many AI
 * apps, tokens, profiles, confirmations and signed-in browsers, plus a hub with a few hundred other
 * people for the admin panel. The owner is the test hub's admin (`ADMIN`).
 *
 * `growHeavyUser(hub, to, from)` adds what `to` has beyond `from`, so a test can measure the pages
 * with a little of everything and again with a lot (`heavy-user.test.ts`). `HEAVY_USER=1` in the
 * visual test seeds the full `HEAVY` profile (docs/TESTING.md, «Тяжёлый пользователь»).
 */
export interface HeavyProfile {
  accounts: number;
  /** Triggers in the person's own workspace and again in the team (a workspace may have 50). */
  triggers: number;
  /** Events recorded per trigger (most of them done, some waiting for the AI's check). */
  eventsPerTrigger: number;
  /** Rows in the activity log, spread over 90 days. */
  toolCalls: number;
  /** People in the owner's team besides the owner. */
  teamMembers: number;
  /** Accounts of the team (most the team's own, some shared by members). */
  teamAccounts: number;
  aiApps: number;
  tokens: number;
  /** Access profiles. */
  profiles: number;
  /** Actions waiting for the owner's confirmation. */
  confirmations: number;
  /** Other browsers the owner is signed in to. */
  sessions: number;
  /** Other people on the hub (admin panel lists). */
  otherUsers: number;
}

/** The size the pages were measured at in the heavy-user check of Dec 2026. */
export const HEAVY: HeavyProfile = {
  accounts: 55,
  triggers: 50,
  eventsPerTrigger: 5,
  toolCalls: 60_000,
  teamMembers: 19,
  teamAccounts: 15,
  aiApps: 12,
  tokens: 25,
  profiles: 15,
  confirmations: 30,
  sessions: 12,
  otherUsers: 300,
};

export const EMPTY: HeavyProfile = {
  accounts: 0,
  triggers: 0,
  eventsPerTrigger: 0,
  toolCalls: 0,
  teamMembers: 0,
  teamAccounts: 0,
  aiApps: 0,
  tokens: 0,
  profiles: 0,
  confirmations: 0,
  sessions: 0,
  otherUsers: 0,
};

/** Connectors the heavy user's accounts use (all connect without a sign-in at the service). */
const SERVICES = ['demo', 'github', 'gmail', 'gcal', 'slack', 'notion', 'todoist', 'gdrive', 'outlook'];
const TEAM_NAME = 'Acme customer operations across Europe and the Americas';

/** A label as long as people really give them, now and then. */
function label(service: string, i: number): string {
  return i % 7 === 0
    ? `${service} — customer success shared inbox for the EMEA region (archived threads ${i})`
    : `${service} ${i}`;
}

export interface HeavyUser {
  workspaceId: string;
  userId: string;
  teamId: string;
  teamSlug: string;
}

type SessionPrincipal = { kind: 'session'; userId: string; workspaceId: string; scopes: [] };

/** Gives the hub's admin everything in `to` beyond what `from` already gave them. */
export async function growHeavyUser(
  hub: TestHub,
  to: HeavyProfile = HEAVY,
  from: HeavyProfile = EMPTY,
): Promise<HeavyUser> {
  const s = hub.services;
  const pool = s.database.pool;
  const range = (key: keyof HeavyProfile) =>
    Array.from({ length: Math.max(0, to[key] - from[key]) }, (_, n) => from[key] + n + 1);
  const owner = (await s.db.query.users.findFirst({ where: (u, { eq }) => eq(u.email, ADMIN.email) }))!;
  const [home] = await s.users.ownedWorkspaces(owner.id);
  const workspaceId = home!.id;
  await s.entitlements.setPlan(workspaceId, 'unlimited');
  // Opens the vault of the request this runs in (`TestBrowser.inVault`): accounts sealed in it are
  // read when their trigger events are recorded.
  await s.vaultScopes.prepare();
  const principal: SessionPrincipal = { kind: 'session', userId: owner.id, workspaceId, scopes: [] };

  // Accounts: many services, a few with long names, some switched off or needing a new sign-in.
  const known = new Set(s.connectors.builtin.all().map((c) => c.id));
  const services = SERVICES.filter((id) => known.has(id));
  for (const i of range('accounts')) {
    const connectorId = services[i % services.length]!;
    const account = await s.accounts.create(workspaceId, {
      connectorId,
      name: `${connectorId}${i}`,
      label: label(connectorId, i),
      credentials: connectorId === 'demo' ? { secret: `secret-${i}` } : {},
    });
    if (i % 11 === 0)
      await s.accounts.markStatus(account.id, 'needs_reauth', 'Token has been expired or revoked.');
    if (i % 13 === 0) await s.accounts.update(workspaceId, account.id, { enabled: false });
  }
  const accounts = await s.accounts.list(workspaceId);
  const accountIds = accounts.map((a) => a.id);

  // Months of calls: plain rows (the log is not encrypted), over every account.
  if (to.toolCalls > from.toolCalls)
    await pool.query(
      `insert into tool_calls (workspace_id, account_id, connector_id, action, tool_name, principal_type,
                               principal_id, status, outcome, risk, duration_ms, created_at, error_message)
         select $1, ids[1 + i % array_length(ids, 1)], 'demo', 'echo', 'demo_echo', 'session', $2,
                case when i % 25 = 0 then 'error' else 'ok' end, case when i % 25 = 0 then 'timeout' end,
                'read', 40 + i % 700, now() - (random() * interval '90 days'),
                case when i % 25 = 0 then 'The service did not answer in time' end
         from generate_series(1, $3::int) i, (select $4::text[] as ids) a`,
      [workspaceId, owner.id, to.toolCalls - from.toolCalls, accountIds],
    );

  // A team with members, some with very long names, and its accounts.
  const teams = await s.users.ownedWorkspaces(owner.id);
  const team = teams.find((w) => w.kind === 'team') ?? (await s.teams.create(owner, TEAM_NAME));
  for (const i of range('teamMembers')) {
    const { user } = await s.users.signInEmail(`member${i}@example.com`);
    const name = i % 5 === 0 ? `Maximilian Alexander von Hohenberg-Schwarzenfeld ${i}` : `Member ${i}`;
    await s.users.setProfile(user.id, { name });
    const role = i % 6 === 0 ? 'admin' : 'member';
    const { url } = await s.teams.invite(owner.id, team.id, { email: user.email, role });
    await s.teams.accept(new URL(url).pathname.split('/').at(-1)!, { id: user.id, email: user.email, name });
  }
  const members = (await s.teams.members(team.id)).filter((m) => m.role !== 'owner');
  for (const i of range('teamAccounts')) {
    const connectorId = i % 3 === 0 ? 'gmail' : 'todoist';
    // Most belong to the team, every fourth to a member who shared it.
    const sharer = i % 4 === 0 && members.length > 0 ? members[i % members.length]!.userId : null;
    await s.accounts.create(
      team.id,
      { connectorId, name: `shared${i}`, label: label(`Shared ${connectorId}`, i) },
      { userId: sharer },
    );
  }

  // Triggers on the mailboxes, in the person's own workspace and in the team (team accounts only).
  for (const workspace of [workspaceId, team.id]) {
    const mailboxes = (await s.triggers.service.watchable(workspace)).mail
      .filter((a) => a.enabled && (workspace === workspaceId || a.ownerUserId === null))
      .map((a) => `${a.connectorId}:${a.name}`);
    if (mailboxes.length > 0)
      await addTriggers(hub, { ...principal, workspaceId: workspace }, mailboxes, to, from);
  }

  // AI apps, tokens, profiles, held-back actions, browsers.
  const apps = [];
  for (const i of range('aiApps'))
    apps.push(
      await s.aiClients.ensure(workspaceId, { name: `AI app ${i}`, kind: 'oauth', matchKey: `client-${i}` }),
    );
  for (const i of range('tokens'))
    await s.apiTokens.create({ workspaceId, userId: owner.id, name: `Token ${i}`, scopes: ['mcp', 'api'] });
  for (const i of range('profiles'))
    await s.personas.create(workspaceId, {
      slug: `profile-${i}`,
      name: i % 4 === 0 ? `Customer support for enterprise accounts in the EMEA region ${i}` : `Profile ${i}`,
      accountIds: accountIds.slice(i % accountIds.length, (i % accountIds.length) + 8),
    });
  for (const i of range('confirmations')) {
    const account = accounts[i % accounts.length]!;
    const app = apps[i % Math.max(1, apps.length)];
    await s.pendingCalls.requestConfirmation({
      principal: { ...principal, ...(app ? { aiClientId: app.id } : {}) },
      toolName: `${account.connectorId}_send`,
      connectorId: account.connectorId,
      action: 'send',
      accountId: account.id,
      risk: 'dangerous',
      reason: `Send the weekly report to the finance team (${i})`,
      args: { to: `finance${i}@example.com`, text: `Report ${i}` },
      channels: ['web'],
      undoWindowSeconds: 0,
    });
  }
  for (const i of range('sessions'))
    await s.sessions.create(owner.id, {
      amr: ['pwd'],
      ip: `203.0.113.${i % 250}`,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_2) AppleWebKit/605.1.15 Safari/605.1.15',
    });

  // Other people on the hub, for the admin panel's lists.
  if (to.otherUsers > from.otherUsers)
    await pool.query(
      `insert into users (id, email, name, created_at, last_login_at)
         select 'usr_other' || n, 'person' || n || '@example.com', 'Person ' || n,
                now() - (n || ' hours')::interval, now() - (n || ' minutes')::interval
         from generate_series($1::int, $2::int) n`,
      [from.otherUsers + 1, to.otherUsers],
    );
  await pool.query('analyze');
  return { workspaceId, userId: owner.id, teamId: team.id, teamSlug: team.slug! };
}

async function addTriggers(
  hub: TestHub,
  principal: SessionPrincipal,
  mailboxes: string[],
  to: HeavyProfile,
  from: HeavyProfile,
): Promise<void> {
  const { service, store } = hub.services.triggers;
  // A workspace may have 50 triggers; one that already has some (a visual test's) gets the rest.
  const room = 50 - (await store.list(principal.workspaceId)).length;
  for (let i = from.triggers + 1; i <= Math.min(to.triggers, from.triggers + room); i++) {
    await service.create(principal, {
      name:
        i % 9 === 0
          ? `Forward every invoice from suppliers in the Netherlands and Belgium to accounting ${i}`
          : `Rule ${i}`,
      when: 'mail',
      account: mailboxes[i % mailboxes.length]!,
      filter: { from: `sender${i}@example.com` },
      do: 'check',
    });
  }
  // Events on every trigger, old and new.
  for (const [i, trigger] of (await store.list(principal.workspaceId)).entries()) {
    // Only the ones made here watch one mailbox (a trigger on every account has no account to name).
    if (!trigger.accountIds[0] || trigger.source !== 'mail') continue;
    const firstEvent = i < from.triggers ? from.eventsPerTrigger + 1 : 1;
    for (let e = firstEvent; e <= to.eventsPerTrigger; e++) {
      await store.recordEvent({
        trigger,
        accountId: trigger.accountIds[0]!,
        item: {
          source: 'mail',
          service: 'gmail',
          account: 'main',
          id: `mail-${i}-${e}`,
          from: `Sender ${e} <sender${e}@example.com>`,
          subject: `Invoice ${i}-${e} for the quarterly subscription renewal`,
          text: 'Please find attached the invoice for the next quarter.',
          at: new Date(Date.now() - e * 3_600_000).toISOString(),
        },
        eventKey: `mail:${trigger.id}:${e}`,
        counterpartKey: `sender${e}`,
        status: e === 1 && i % 4 === 0 ? 'new' : 'done',
      });
    }
  }
}
