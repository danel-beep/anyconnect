import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from '../helpers.js';
import { AI_CLIENTS, SimulatedAiClient, serveClientDocuments } from './ai-clients.js';
import { FakeInternet } from './fake-internet.js';
import { FakeGoogle, type GoogleUser } from './fakes/google.js';
import { allow, approveOnWeb, pendingIdOf, signInWithGoogle, textOf } from './journey.js';

/**
 * A team end to end, the way two colleagues actually use it: Ann signs up with Google and creates
 * the team; Bob joins from the invitation link; Ann adds the team's one address to Claude, Bob to
 * ChatGPT, each signs in as themselves and connects their own Gmail from the chat. "My mail" is
 * then each one's own, the team's mailbox is everyone's, an email waits for whoever sent it, and
 * when Bob is removed his ChatGPT is cut off and his mailbox goes home with him.
 *
 * Production code throughout (OAuth server, consent, Google sign-in, Gmail connector, executor);
 * only the internet is fake.
 */
describe('a team end to end: one address, Claude and ChatGPT, each member’s own Gmail', () => {
  let hub: TestHub;
  let internet: FakeInternet;
  let google: FakeGoogle;
  let teamUrl = '';
  let slug = '';
  const ann = {} as { google: GoogleUser; browser: TestBrowser; claude: SimulatedAiClient };
  const bob = {} as { google: GoogleUser; browser: TestBrowser; chatgpt: SimulatedAiClient };
  let support: GoogleUser;

  const mail = (to: string, subject: string) => ({
    from: 'Customer <customer@contoso.example>',
    to,
    subject,
    body: `${subject}.`,
    date: '2026-11-20T10:00:00Z',
    labels: ['INBOX', 'UNREAD'],
  });
  const csrfOf = async (browser: TestBrowser, path: string) =>
    TestBrowser.hiddenInputs(await (await browser.request(path)).text()).csrf!;
  /** Follows a connect link from the chat: Google asks the signed-in user, the account is added. */
  const connectMailbox = async (browser: TestBrowser, url: string, as: GoogleUser) => {
    google.signedIn = as;
    const { response, url: landed } = await browser.walk(url);
    expect(response.status, `${landed} ${await response.clone().text()}`).toBe(200);
    expect(await response.text()).toContain(as.email);
  };

  beforeAll(async () => {
    await resetDatabase();
    internet = new FakeInternet();
    google = new FakeGoogle().install(internet);
    serveClientDocuments(internet);
    ann.google = google.addUser({
      email: 'ann@northwind.example',
      name: 'Ann Lee',
      hd: 'northwind.example',
      mailbox: [mail('ann@northwind.example', 'Contract for Ann')],
    });
    bob.google = google.addUser({
      email: 'bob@northwind.example',
      name: 'Bob Stone',
      hd: 'northwind.example',
      mailbox: [mail('bob@northwind.example', 'Salary review for Bob')],
    });
    support = google.addUser({
      email: 'support@northwind.example',
      name: 'Northwind Support',
      hd: 'northwind.example',
      mailbox: [mail('support@northwind.example', 'Ticket 501: printer')],
    });
    hub = await startTestHub({
      internet,
      seed: false,
      env: { ...google.env, CONFIRMATION_WAIT_SECONDS: '0' },
    });
    ann.browser = new TestBrowser(hub.baseUrl, internet.fetch);
    bob.browser = new TestBrowser(hub.baseUrl, internet.fetch);
  });

  afterAll(async () => {
    await ann.claude?.close();
    await bob.chatgpt?.close();
    await hub?.close();
  });

  it('Ann signs up with Google and creates the team; Bob joins from the invitation link', async () => {
    google.signedIn = ann.google;
    const { url: home } = await ann.browser.walk('/auth/google?next=%2Fapp%2Fteams');
    expect(home.pathname).toBe('/app/teams');
    const created = await ann.browser.request('/app/teams', {
      form: { csrf: await csrfOf(ann.browser, '/app/teams'), name: 'Northwind' },
    });
    expect(created.status).toBe(303);
    const teamPage = created.headers.get('location')!;
    slug = teamPage.split('/').at(-1)!;
    teamUrl = `${hub.mcpUrl}/team/${slug}`;
    expect(await (await ann.browser.request(teamPage)).text()).toContain(teamUrl);

    const invited = await ann.browser.request(`${teamPage}/invite`, {
      form: { csrf: await csrfOf(ann.browser, teamPage), email: bob.google.email, role: 'member' },
    });
    const link = new URL((await invited.text()).match(/https?:\/\/[^"<\s]+\/invite\/ac_inv_[\w-]+/)![0]);

    // Bob is new: the link asks him to sign in, Google brings him back to it, and he joins.
    google.signedIn = bob.google;
    const { url: back } = await bob.browser.walk(`/auth/google?next=${encodeURIComponent(link.pathname)}`);
    expect(back.pathname).toBe(link.pathname);
    const joined = await bob.browser.request(link.pathname, {
      form: { csrf: await csrfOf(bob.browser, link.pathname) },
    });
    expect(joined.headers.get('location')).toBe(teamPage);
    const team = (await hub.services.teams.bySlug(slug))!;
    expect((await hub.services.teams.members(team.id)).map((m) => [m.handle, m.role])).toEqual([
      ['ann', 'owner'],
      ['bob', 'member'],
    ]);
  });

  it('each adds the same address to their own AI app and signs in as themselves', async () => {
    const signIn = (browser: TestBrowser, client: SimulatedAiClient) => async (authorizationUrl: URL) => {
      expect(authorizationUrl.searchParams.get('resource')).toBe(teamUrl);
      const consent = await signInWithGoogle(browser, authorizationUrl);
      const page = await consent.clone().text();
      expect(page).toContain('Northwind');
      return allow(browser, consent, client.profile);
    };
    ann.claude = new SimulatedAiClient(AI_CLIENTS.find((c) => c.id === 'claude')!, teamUrl);
    bob.chatgpt = new SimulatedAiClient(AI_CLIENTS.find((c) => c.id === 'chatgpt')!, teamUrl);
    // The sign-in window is a fresh browser each time, as in the apps; Google knows who is signed in.
    google.signedIn = ann.google;
    await ann.claude.connect(signIn(new TestBrowser(hub.baseUrl, internet.fetch), ann.claude));
    google.signedIn = bob.google;
    await bob.chatgpt.connect(signIn(new TestBrowser(hub.baseUrl, internet.fetch), bob.chatgpt));
    expect(ann.claude.mcp.getInstructions()).toContain('you act for Ann Lee');
    expect(bob.chatgpt.mcp.getInstructions()).toContain('you act for Bob Stone');
    // Running the team from the chat is on the list, for the owner too (whose list is the longest);
    // what only admins may do is not offered to Bob.
    const annTools = await ann.claude.toolNames();
    expect(annTools).toEqual(
      expect.arrayContaining(['manyplug_team', 'manyplug_invite_member', 'manyplug_share_account']),
    );
    expect(annTools).toContain('manyplug_connect_account');
    const bobTools = await bob.chatgpt.toolNames();
    expect(bobTools).toEqual(expect.arrayContaining(['manyplug_team', 'manyplug_share_account']));
    expect(bobTools).not.toContain('manyplug_invite_member');
  });

  it('each connects their own Gmail from the chat, and “my mail” is their own', async () => {
    const link = async (client: SimulatedAiClient, args: Record<string, unknown>) => {
      const result = await client.call('manyplug_connect_account', args);
      expect(result.isError, textOf(result)).toBeFalsy();
      return (result.structuredContent as { url: string }).url;
    };
    await connectMailbox(ann.browser, await link(ann.claude, { service: 'gmail' }), ann.google);
    await connectMailbox(bob.browser, await link(bob.chatgpt, { service: 'gmail' }), bob.google);

    // One mailbox each: no account to pick, the AI just searches.
    const annSees = textOf(await ann.claude.call('gmail_search', { query: 'in:inbox' }));
    expect(annSees).toContain('Contract for Ann');
    expect(annSees).not.toContain('Salary review');
    // "Everything" is everything Ann may use, which is not Bob's mailbox.
    const bobSees = textOf(await bob.chatgpt.call('gmail_search', { query: 'in:inbox' }));
    expect(bobSees).toContain('Salary review for Bob');
    expect(bobSees).not.toContain('Contract for Ann');
    expect((await ann.claude.call('gmail_search', { account: 'bob', query: 'x' })).isError).toBe(true);
  });

  it('the team’s mailbox, connected by Ann, is everyone’s', async () => {
    const result = await ann.claude.call('manyplug_connect_account', {
      service: 'gmail',
      label: 'Support',
      name: 'support',
      for_team: true,
    });
    await connectMailbox(ann.browser, (result.structuredContent as { url: string }).url, support);
    const bobReads = textOf(await bob.chatgpt.call('gmail_search', { account: 'support', query: 'ticket' }));
    expect(bobReads).toContain('Ticket 501');
    // Now there is a choice: "mine" is Bob's own, "all" is what he may use, never Ann's.
    const mine = textOf(await bob.chatgpt.call('gmail_search', { account: 'mine', query: 'in:inbox' }));
    expect(mine).toContain('Salary review');
    expect(mine).not.toContain('Ticket 501');
    const all = textOf(await bob.chatgpt.call('gmail_search', { account: 'all', query: 'in:inbox' }));
    expect(all).toContain('Ticket 501');
    expect(all).not.toContain('Contract for Ann');
  });

  it('an email waits for whoever sent it: Bob confirms his, Ann cannot', async () => {
    const held = await bob.chatgpt.call('gmail_send', {
      account: 'bob',
      to: ['dana@contoso.example'],
      subject: 'Offer',
      body: 'Hi Dana, here is the offer.',
    });
    const text = textOf(held);
    expect(text).toContain('/confirm/');
    expect((await ann.browser.request(`/confirm/${pendingIdOf(text)}`)).status).toBe(404);
    expect(bob.google.sent).toHaveLength(0);
    await approveOnWeb(bob.browser, text);
    await hub.services.pendingRunner.tick();
    expect(bob.google.sent).toHaveLength(1);
    expect(ann.google.sent).toHaveLength(0);
  });

  it('removed from the team, Bob’s ChatGPT is cut off and his mailbox goes home with him', async () => {
    const team = (await hub.services.teams.bySlug(slug))!;
    const bobId = (await hub.services.teams.members(team.id)).find((m) => m.handle === 'bob')!.userId;
    const teamPage = `/app/team/${slug}`;
    const removed = await ann.browser.request(`${teamPage}/members/${bobId}/remove`, {
      form: { csrf: await csrfOf(ann.browser, teamPage) },
    });
    expect(removed.status).toBe(303);
    await expect(bob.chatgpt.open()).rejects.toThrow();
    const home = (await hub.services.users.personalWorkspace(bobId))!;
    expect((await hub.services.accounts.list(home.id)).map((a) => a.connectorId)).toEqual(['gmail']);
    expect((await hub.services.accounts.list(team.id)).map((a) => a.name).sort()).toEqual(['ann', 'support']);
    // Ann's Claude goes on as before.
    expect(textOf(await ann.claude.call('gmail_search', { account: 'mine', query: 'in:inbox' }))).toContain(
      'Contract for Ann',
    );
  });
});
