import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConnectorRegistry } from '../src/connectors/registry.js';
import { defineConnector } from '../src/connectors/sdk.js';
import { createUser } from '../src/core/identity.js';
import type { Principal } from '../src/core/principal.js';
import { workspaceInvitations, workspaces } from '../src/db/schema.js';
import type { ToolCallResult } from '../src/hub/result.js';
import { resetDatabase, resultJson, startTestHub, TestBrowser, type TestHub } from './helpers.js';

/** A notebook per account: one action that reads and one that writes. */
const notes = defineConnector({
  id: 'notes',
  name: 'Notes',
  description: 'A notebook per account',
  version: '1.0.0',
  actions: (action) => [
    action({
      name: 'read',
      description: 'Reads the notes',
      input: z.object({}),
      hints: { readOnly: true },
      run: (_input, ctx) => ({ notebook: ctx.account.name }),
    }),
    action({
      name: 'add',
      description: 'Adds a note',
      input: z.object({ text: z.string() }),
      risk: 'write',
      run: ({ text }, ctx) => ({ added: text, notebook: ctx.account.name }),
    }),
  ],
});

interface Person {
  id: string;
  name: string;
  email: string;
  personal: string;
  browser: TestBrowser;
}

const DAY = 86_400_000;

/**
 * A team's whole life, scene by scene (`docs/TEAMS.md`): invitations that are replaced, taken back
 * or run out; rules and confirmations that belong to whoever they concern; a Free payer's month
 * running out for everyone; people leaving or deleting their account; and two teams side by side
 * that never see into each other. `teams.e2e.test.ts` covers the main path; this covers the turns.
 */
describe('team journey: invitations, rules, confirmations, limits, leaving and isolation', () => {
  let hub: TestHub;
  let teamId = '';
  let slug = '';
  let teamPage = '';
  /** A second team, Dee's, where only Eve is also a member. */
  let otherId = '';
  let otherSlug = '';
  const people: Record<'ann' | 'bob' | 'cy' | 'dee' | 'eve', Person> = {} as never;

  const as = (who: Person, extra: Partial<Principal> = {}): Principal => ({
    kind: 'api_token',
    userId: who.id,
    workspaceId: teamId,
    scopes: ['mcp'],
    ...extra,
  });
  const catalogOf = (principal: Principal) => hub.services.hub.getCatalog(principal);
  const call = async (principal: Principal, tool: string, args: Record<string, unknown> = {}) =>
    hub.services.hub.callTool(principal, await catalogOf(principal), tool, args);
  const json = (result: ToolCallResult): any => resultJson(result);
  const text = (result: ToolCallResult) => JSON.stringify(result.content);
  const page = async (who: Person, path: string) => who.browser.request(path);
  const post = async (who: Person, path: string, form: Record<string, string> = {}) => {
    const csrf = TestBrowser.hiddenInputs(await (await page(who, '/app/teams')).text()).csrf!;
    return who.browser.request(path, { form: { csrf, ...form } });
  };
  const tokenOf = (url: string) => new URL(url).pathname.split('/').at(-1)!;
  const join = async (who: Person, workspaceId = teamId, role: 'admin' | 'member' = 'member') => {
    const owner = (await hub.services.teams.members(workspaceId)).find((m) => m.role === 'owner')!;
    const { url } = await hub.services.teams.invite(owner.userId, workspaceId, { email: who.email, role });
    await hub.services.teams.accept(tokenOf(url), { id: who.id, email: who.email, name: who.name });
  };
  const notebook = (workspaceId: string, label: string, ownerUserId: string | null) =>
    hub.services.accounts.create(workspaceId, { connectorId: 'notes', label }, { userId: ownerUserId });
  const rpc = (url: string, token: string) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
  /** Uses up n actions of a payer's month, as the meter would. */
  const useActions = async (payerId: string, n: number) => {
    await hub.services.database.pool.query(
      `INSERT INTO billing_usage (payer_id, day, workspace_id, calls) VALUES ($1, $2, $1, $3)
       ON CONFLICT (payer_id, day, workspace_id) DO UPDATE SET calls = billing_usage.calls + EXCLUDED.calls`,
      [payerId, new Date().toISOString().slice(0, 10), n],
    );
  };

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({
      connectors: new ConnectorRegistry().register(notes),
      seed: false,
      env: { BILLING_PROVIDER: 'test', CONFIRMATION_WAIT_SECONDS: '0' },
    });
    const db = hub.services.db;
    for (const [key, name] of [
      ['ann', 'Ann Lee'],
      ['bob', 'Bob Stone'],
      ['cy', 'Cy Park'],
      ['dee', 'Dee Moss'],
      ['eve', 'Eve Hart'],
    ] as const) {
      const email = `${key}@example.com`;
      const password = `${key}-correct-horse-battery`;
      const { user, workspace } = await createUser(db, { email, password, name });
      people[key] = {
        id: user.id,
        name,
        email,
        personal: workspace.id,
        browser: new TestBrowser(hub.baseUrl),
      };
      // Past the trial and its steps: everyone is on Free, 150 actions and 3 accounts a month.
      await db
        .update(workspaces)
        .set({ createdAt: new Date(Date.now() - 90 * DAY), startedAt: new Date(Date.now() - 90 * DAY) })
        .where(eq(workspaces.id, workspace.id));
      expect((await people[key].browser.login(email, password)).status).toBe(303);
    }
    const team = await hub.services.teams.create(people.ann, 'Acme');
    teamId = team.id;
    slug = team.slug!;
    teamPage = `/app/team/${slug}`;
    const other = await hub.services.teams.create(people.dee, 'Globex');
    otherId = other.id;
    otherSlug = other.slug!;
  });

  afterAll(async () => {
    await hub?.close();
  });

  it('invitations: a new link replaces the old one, and a taken-back or expired link stops working', async () => {
    const { teams, db } = hub.services;
    const first = await teams.invite(people.ann.id, teamId, { email: people.bob.email });
    const second = await teams.invite(people.ann.id, teamId, { email: people.bob.email });
    // The first link died with the second; only one place is held.
    expect((await page(people.bob, new URL(first.url).pathname)).status).toBe(404);
    await expect(teams.accept(tokenOf(first.url), people.bob)).rejects.toMatchObject({ status: 404 });
    expect((await teams.invitations(teamId)).map((i) => i.email)).toEqual([people.bob.email]);

    // Admins invite; members do not, and they do not see who is invited either.
    const forCy = await teams.invite(people.ann.id, teamId, { email: people.cy.email, role: 'admin' });
    const joined = await post(people.bob, new URL(second.url).pathname);
    expect(joined.headers.get('location')).toBe(teamPage);
    await expect(teams.invite(people.bob.id, teamId, { email: 'x@example.com' })).rejects.toMatchObject({
      code: 'team_admin_only',
    });
    await expect(teams.revokeInvitation(people.bob.id, teamId, forCy.invitation.id)).rejects.toMatchObject({
      code: 'team_admin_only',
    });
    expect(await (await page(people.bob, teamPage)).text()).not.toContain(people.cy.email);
    expect(await (await page(people.ann, teamPage)).text()).toContain(people.cy.email);
    await expect(teams.invite(people.ann.id, teamId, { email: people.bob.email })).rejects.toMatchObject({
      code: 'already_member',
    });

    // Taken back from the page: the link stops working at once.
    const stray = await teams.invite(people.ann.id, teamId, { email: 'stray@example.com' });
    const revoked = await post(people.ann, `${teamPage}/invitations/${stray.invitation.id}/revoke`);
    expect(revoked.status).toBe(303);
    expect((await page(people.bob, new URL(stray.url).pathname)).status).toBe(404);
    // An invitation is the team's: another team's admin cannot take it back from theirs.
    await expect(teams.revokeInvitation(people.dee.id, otherId, forCy.invitation.id)).rejects.toMatchObject({
      status: 404,
    });

    // Run out after 14 days: it no longer opens nor holds a place.
    const late = await teams.invite(people.ann.id, teamId, { email: 'late@example.com' });
    await db
      .update(workspaceInvitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(workspaceInvitations.id, late.invitation.id));
    expect((await page(people.ann, new URL(late.url).pathname)).status).toBe(404);
    expect((await teams.invitations(teamId)).map((i) => i.email)).toEqual([people.cy.email]);

    await teams.accept(tokenOf(forCy.url), people.cy);
    expect((await teams.members(teamId)).map((m) => [m.handle, m.role])).toEqual([
      ['ann', 'owner'],
      ['bob', 'member'],
      ['cy', 'admin'],
    ]);
  });

  it('joining at the same moment: a double click joins once, two people with one name both join', async () => {
    const { teams } = hub.services;
    const { url } = await teams.invite(people.ann.id, teamId, {
      email: 'sam@one.example',
    });
    const second = await teams.invite(people.ann.id, teamId, { email: 'sam@two.example' });
    const [one, two] = await Promise.all(
      ['sam@one.example', 'sam@two.example'].map((email) =>
        createUser(hub.services.db, { email, password: 'sam-correct-horse-battery', name: 'Sam' }),
      ),
    );
    const sam1 = { id: one!.user.id, email: 'sam@one.example', name: 'Sam' };
    const sam2 = { id: two!.user.id, email: 'sam@two.example', name: 'Sam' };
    // The same person clicks twice, and another Sam joins at the very same time.
    const outcomes = await Promise.allSettled([
      teams.accept(tokenOf(url), sam1),
      teams.accept(tokenOf(url), sam1),
      teams.accept(tokenOf(second.url), sam2),
    ]);
    for (const o of outcomes) if (o.status === 'rejected') expect(o.reason).toMatchObject({ status: 404 }); // used up, not a crash
    expect(outcomes.filter((o) => o.status === 'fulfilled').length).toBeGreaterThanOrEqual(2);
    const sams = (await teams.members(teamId)).filter((m) => m.name === 'Sam').map((m) => m.handle);
    expect(sams.sort()).toEqual(['sam', 'sam2']);
    for (const sam of [sam1, sam2]) await teams.removeMember(people.ann.id, teamId, sam.id);
  });

  it('rules: members set them on their own accounts, admins for everyone, and nobody sees others’', async () => {
    await notebook(teamId, 'Notes', people.ann.id);
    await notebook(teamId, 'Notes', people.bob.id);
    await notebook(teamId, 'Office', null);
    const bob = () => as(people.bob);
    const ann = () => as(people.ann);

    // Bob tightens his own notebook: his writes there now wait for him.
    const own = await call(bob(), 'manyplug_set_rule', { account: 'notes:bob', confirm: 'always' });
    expect(own.isError, text(own)).toBeFalsy();
    expect(text(await call(bob(), 'notes_add', { account: 'bob', text: 'a' }))).toContain('/confirm/');
    // Not on the team's, not on everything, not on Ann's (which he cannot even see).
    for (const args of [
      { account: 'notes:office', confirm: 'always' },
      { confirm: 'always' },
      { account: 'notes:ann', confirm: 'always' },
    ]) {
      const refused = await call(bob(), 'manyplug_set_rule', args);
      expect(refused.isError, JSON.stringify(args)).toBe(true);
    }
    // Shared with him to write, Ann's notebook is still hers to set rules on.
    const annNotes = (await hub.services.accounts.findByName(teamId, 'notes', 'ann'))!;
    await hub.services.teams.share(people.ann.id, teamId, annNotes.id, people.bob.id, 'write');
    expect((await call(bob(), 'manyplug_set_rule', { account: 'notes:ann', access: 'read' })).isError).toBe(
      true,
    );
    await hub.services.teams.share(people.ann.id, teamId, annNotes.id, people.bob.id, null);

    // The owner tightens the team account for everyone, and it applies to Bob at once.
    const office = await call(ann(), 'manyplug_set_rule', { account: 'notes:office', confirm: 'always' });
    expect(office.isError, text(office)).toBeFalsy();
    expect(text(await call(bob(), 'notes_add', { account: 'office', text: 'b' }))).toContain('/confirm/');

    // Each sees the rules on what they may use: Ann not Bob's, Bob not Ann's.
    const annOwn = await call(ann(), 'manyplug_set_rule', { account: 'notes:ann', access: 'read' });
    expect(annOwn.isError, text(annOwn)).toBeFalsy();
    const rulesOf = async (p: Principal) =>
      (json(await call(p, 'manyplug_rules')).rules as { account?: string }[]).map((r) => r.account);
    expect((await rulesOf(ann())).sort()).toEqual(['notes:ann', 'notes:office']);
    expect((await rulesOf(bob())).sort()).toEqual(['notes:bob', 'notes:office']);
  });

  it('confirmations: they reach whoever asked, nobody else can decide them, and leaving cancels them', async () => {
    const { pendingCalls } = hub.services;
    const held = (await pendingCalls.listOpenFor(people.bob.id)).filter((r) => r.action === 'add');
    expect(held).toHaveLength(2);
    expect(await pendingCalls.listOpenFor(people.ann.id)).toEqual([]);
    const [mine] = held;
    // Ann runs the team, yet Bob's held action is not hers to see or approve.
    expect((await page(people.ann, `/confirm/${mine!.id}`)).status).toBe(404);
    const csrf = TestBrowser.hiddenInputs(await (await page(people.ann, '/confirm')).text()).csrf!;
    const forged = await people.ann.browser.request(`/confirm/${mine!.id}`, {
      form: { csrf, decision: 'approve' },
    });
    expect(forged.status).toBe(404);
    expect((await pendingCalls.get(mine!.id))?.status).toBe('awaiting_confirmation');
    expect(await (await page(people.bob, '/confirm')).text()).toContain(mine!.id);

    // A shared key's actions wait for the admin who made it.
    const { token } = await hub.services.apiTokens.create({
      workspaceId: teamId,
      userId: people.cy.id,
      name: 'Office bot',
      scopes: ['mcp'],
      shared: true,
    });
    const viaKey = await call(as(people.cy, { shared: true }), 'notes_add', { account: 'office', text: 'c' });
    expect(text(viaKey)).toContain('/confirm/');
    expect((await pendingCalls.listOpenFor(people.cy.id)).map((r) => r.action)).toEqual(['add']);
    expect((await rpc(`${hub.mcpUrl}/team/${slug}`, token)).status).toBe(200);

    // Cy leaves: the key stops and her held action is called off; Bob's stay his.
    await hub.services.teams.leave(people.cy.id, teamId);
    expect((await rpc(`${hub.mcpUrl}/team/${slug}`, token)).status).toBe(401);
    expect(await pendingCalls.listOpenFor(people.cy.id)).toEqual([]);
    // Bob is removed: what waited for him is called off too.
    await hub.services.teams.removeMember(people.ann.id, teamId, people.bob.id);
    const after = await Promise.all(held.map((r) => pendingCalls.get(r.id)));
    expect(after.map((r) => r?.status ?? 'gone')).not.toContain('awaiting_confirmation');
    await join(people.bob);
    await join(people.cy, teamId, 'admin');
  });

  it('roles: an admin made a member no longer answers for the shared keys they made', async () => {
    const { apiTokens, pendingCalls, teams } = hub.services;
    const { token } = await apiTokens.create({
      workspaceId: teamId,
      userId: people.cy.id,
      name: 'Night bot',
      scopes: ['mcp'],
      shared: true,
    });
    const held = await call(as(people.cy, { shared: true }), 'notes_add', { account: 'office', text: 'd' });
    expect(text(held)).toContain('/confirm/');
    const [waiting] = await pendingCalls.listOpenFor(people.cy.id);
    expect(waiting).toBeDefined();

    const demoted = await post(people.ann, `${teamPage}/members/${people.cy.id}/role`, { role: 'member' });
    expect(demoted.status).toBe(303);
    expect((await rpc(`${hub.mcpUrl}/team/${slug}`, token)).status).toBe(401);
    expect((await pendingCalls.get(waiting!.id))?.status).toBe('cancelled');
    // Her own use of the team goes on as a member.
    expect((await call(as(people.cy), 'notes_read', { account: 'office' })).isError).toBeFalsy();
    await teams.setRole(people.ann.id, teamId, people.cy.id, 'admin');
  });

  it('limits: a Free payer’s month runs out for the whole team, and a bigger payer lifts it', async () => {
    const { entitlements } = hub.services;
    await useActions(people.ann.personal, 150);
    await entitlements.setPlan(people.ann.personal, 'free'); // a fresh look at the usage
    const refused = await call(as(people.bob), 'notes_read', { account: 'office' });
    expect(refused.isError).toBe(true);
    // It says whose plan ran out and what the member can do about it.
    expect(text(refused)).toContain('Ann Lee');
    expect(text(refused)).toContain(`/team/${slug}`);

    // Bob buys Pro and pays for the team: everyone works again, on Bob's plan.
    await entitlements.setPlan(people.bob.personal, 'pro');
    const paid = json(await call(as(people.bob), 'manyplug_team_billing', { pay: true }));
    expect(paid.team_billing).toMatchObject({ paid_by: 'the user', plan: 'pro' });
    expect(json(await call(as(people.cy), 'manyplug_plan')).team_billing).toMatchObject({
      paid_by: 'Bob Stone',
    });
    expect((await call(as(people.cy), 'notes_read', { account: 'office' })).isError).toBeFalsy();
    // Ann's own space still has no actions left: paying for a team is not paying for its owner.
    await notebook(people.ann.personal, 'Home', people.ann.id);
    const home = await call({ ...as(people.ann), workspaceId: people.ann.personal }, 'notes_read', {
      account: 'home',
    });
    expect(home.isError).toBe(true);
  });

  it('deleting an account: a payer’s team falls back to its owner, an owner’s team to an admin', async () => {
    const { users, entitlements, teams, accounts } = hub.services;
    expect((await entitlements.entitlements(teamId)).payerId).toBe(people.bob.personal);
    await users.delete(people.bob.id);
    expect((await teams.members(teamId)).map((m) => m.handle)).toEqual(['ann', 'cy']);
    expect((await entitlements.entitlements(teamId)).payerId).toBe(people.ann.personal);
    // Bob's notebook went with him; nobody else's did.
    expect((await accounts.list(teamId)).map((a) => a.name).sort()).toEqual(['ann', 'office']);

    // The owner goes: the longest-standing admin runs the team and pays for it from now on.
    await users.delete(people.ann.id);
    expect((await teams.members(teamId)).map((m) => [m.handle, m.role])).toEqual([['cy', 'owner']]);
    expect((await entitlements.entitlements(teamId)).payerId).toBe(people.cy.personal);
    expect((await accounts.list(teamId)).map((a) => a.name)).toEqual(['office']);
    expect((await call(as(people.cy), 'notes_read', { account: 'office' })).isError).toBeFalsy();
    expect((await page(people.cy, teamPage)).status).toBe(200);
  });

  it('isolation: a member of two teams sees each only through its own address', async () => {
    const { teams, apiTokens } = hub.services;
    await join(people.eve, otherId);
    await join(people.eve, teamId);
    await notebook(otherId, 'Secret', people.dee.id);
    await notebook(otherId, 'Globex office', null);
    await notebook(teamId, 'Eve notes', people.eve.id);
    await notebook(people.eve.personal, 'Eve home', people.eve.id);

    // In Acme Eve sees her notebook there and Acme's: nothing of Globex, nothing of her own space.
    const inAcme = (await catalogOf(as(people.eve))).instructions;
    expect(inAcme).toContain('"eve"');
    expect(inAcme).toContain('"office"');
    for (const name of ['globex_office', 'dee', 'eve_home']) expect(inAcme).not.toContain(`"${name}"`);
    const inGlobex = (await catalogOf(as(people.eve, { workspaceId: otherId }))).instructions;
    expect(inGlobex).toContain('"globex_office"');
    expect(inGlobex).not.toContain('"dee"');
    expect(inGlobex).not.toContain('"office"');

    // An Acme key opens Acme only.
    const { token } = await apiTokens.create({
      workspaceId: teamId,
      userId: people.eve.id,
      name: 'eve',
      scopes: ['mcp'],
    });
    expect((await rpc(`${hub.mcpUrl}/team/${slug}`, token)).status).toBe(200);
    expect((await rpc(`${hub.mcpUrl}/team/${otherSlug}`, token)).status).toBe(401);
    expect((await rpc(hub.mcpUrl, token)).status).toBe(401);

    // Even the count of accounts a service has does not give away someone’s private ones.
    const services = json(await call(as(people.eve, { workspaceId: otherId }), 'manyplug_services'));
    expect(services.services.find((s: { service: string }) => s.service === 'notes').accounts).toBe(1);
    const own = json(await call(as(people.dee, { workspaceId: otherId }), 'manyplug_services'));
    expect(own.services.find((s: { service: string }) => s.service === 'notes').accounts).toBe(2);

    // The pages of one team do not reach into the other, whatever id is put in the form.
    const secret = (await hub.services.accounts.findByName(otherId, 'notes', 'dee'))!;
    const globexOffice = (await hub.services.accounts.findByName(otherId, 'notes', 'globex_office'))!;
    const cyPage = `/app/team/${slug}`;
    for (const [path, form] of [
      [`${cyPage}/share`, { account: secret.id, with: 'team', access: 'read' }],
      [`${cyPage}/share`, { account: globexOffice.id, with: 'team', access: 'full' }],
      [`${cyPage}/accounts/${globexOffice.id}/remove`, {}],
      [`${cyPage}/members/${people.dee.id}/remove`, {}],
      [`${cyPage}/members/${people.dee.id}/role`, { role: 'member' }],
    ] as const) {
      const response = await post(people.cy, path, form);
      expect(response.status, path).toBe(303);
    }
    expect((await hub.services.accounts.list(otherId)).map((a) => a.name).sort()).toEqual([
      'dee',
      'globex_office',
    ]);
    expect(await teams.shares(otherId)).toEqual([]);
    expect((await teams.members(otherId)).map((m) => [m.handle, m.role])).toEqual([
      ['dee', 'owner'],
      ['eve', 'member'],
    ]);
    // And someone outside a team gets nothing from its pages.
    for (const path of [`/app/team/${otherSlug}`, `/app/team/${otherSlug}/billing`])
      expect(
        (await (path.endsWith('billing') ? post(people.cy, path, { pay: '1' }) : page(people.cy, path)))
          .status,
      ).not.toBe(200);
    expect((await hub.services.entitlements.entitlements(otherId)).payerId).toBe(people.dee.personal);
  });
});
