import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAIL_PAGE } from '../../src/connectors/builtin/email/capability.js';
import { LIST_TEXT_CHARS } from '../../src/connectors/messaging-actions.js';
import { DEFAULT_PROFILE, MAX_INSTRUCTIONS_CHARS } from '../../src/hub/catalog.js';
import { estimateTokens } from '../../src/hub/tokens.js';
import { VISIBILITY_LAG_MS } from '../../src/messaging/store.js';
import { registryWithFakeChat } from '../fake-messenger.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from '../helpers.js';
import { AI_CLIENTS, SimulatedAiClient, serveClientDocuments } from './ai-clients.js';
import { FakeInternet } from './fake-internet.js';
import { FakeGoogle, type GmailMessage, type GoogleUser } from './fakes/google.js';
import { signInWithGoogle } from './journey.js';

/**
 * What the AI reads, in tokens, for a typical workspace (two Gmail mailboxes and a messenger with
 * busy chats), measured the way Claude gets it over MCP: the tool list, the server instructions
 * and the answers of everyday calls. Each answer has a budget (estimated tokens, see `tokens.ts`),
 * so a change that makes the AI read more for the same task fails here; the checks beside them
 * make sure the smaller answers still lead to the right tool and account.
 *
 * `AI_TOKENS_DUMP=<dir>` saves every text measured, to count it with a real tokenizer.
 */

const DUMP = process.env.AI_TOKENS_DUMP;

/** About 5% over what each answer cost on 2026-12-31 (docs/TESTING.md, «Токены, которые видит ИИ»). */
const BUDGET = {
  instructions: 350,
  list_accounts: 310,
  search_tools: 1_200,
  gmail_search: 2_060,
  gmail_read: 200,
  list_chats: 490,
  whats_new: 2_050,
  search: 1_960,
  read_chat: 1_700,
};

const NEWS = [
  'Your weekly digest: 12 new posts from people you follow and 3 trending discussions',
  'Flash sale ends tonight — up to 60% off selected items, free shipping on orders over $50',
  'Security alert: a new sign-in to your account from Chrome on Windows',
];
const PERSONAL = [
  'Hi! Are we still on for dinner on Sunday? I booked a table for 7pm at the Italian place near the station.',
  'Here is the signed contract and the invoice for October. Please confirm you received both before Friday.',
  'Quick question about the quarterly report: can you send me the latest numbers for the marketing budget?',
];

function mailbox(owner: string): Omit<GmailMessage, 'id' | 'threadId'>[] {
  const start = Date.UTC(2026, 10, 1);
  return Array.from({ length: 40 }, (_, n) => {
    const bulk = n % 3 === 0;
    return {
      from: bulk
        ? `Newsletter ${n % 5} <news${n % 5}@service${n % 4}.example>`
        : `Person ${n} <person${n}@mail.example>`,
      to: bulk ? owner : `${owner}, Colleague A <a@work.example>, Colleague B <b@work.example>`,
      subject: bulk ? NEWS[n % NEWS.length]! : `Re: project update ${n}`,
      body: `${(bulk ? NEWS : PERSONAL)[n % 3]} `.repeat(4),
      date: new Date(start + n * 3_600_000).toISOString(),
      labels: n % 4 === 0 ? ['INBOX', 'UNREAD'] : ['INBOX'],
    };
  });
}

describe('what the AI reads for a typical workspace', () => {
  let hub: TestHub;
  let internet: FakeInternet;
  let google: FakeGoogle;
  let browser: TestBrowser;
  let claude: SimulatedAiClient;
  let personal: GoogleUser;
  let work: GoogleUser;
  const sizes: Array<[string, number]> = [];

  const measure = (what: string, text: string) => {
    const tokens = estimateTokens(text);
    sizes.push([what, tokens]);
    if (DUMP) writeFileSync(`${DUMP}/${what.replace(/[^a-z0-9_]+/gi, '_')}.txt`, text);
    return tokens;
  };
  let listed = new Set<string>();
  /** Calls a tool as the AI would: directly when listed, otherwise through the hub's call_tool. */
  const seen = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = listed.has(tool)
      ? await claude.call(tool, args)
      : await claude.call('manyplug_call_tool', { name: tool, arguments: args });
    expect(result.isError, result.seen).toBeFalsy();
    return result.seen;
  };

  beforeAll(async () => {
    await resetDatabase();
    internet = new FakeInternet();
    google = new FakeGoogle().install(internet);
    serveClientDocuments(internet);
    personal = google.addUser({ email: 'ann@gmail.com', mailbox: mailbox('ann@gmail.com') });
    work = google.addUser({ email: 'ann@company.example', mailbox: mailbox('ann@company.example') });
    hub = await startTestHub({ internet, seed: false, env: google.env, connectors: registryWithFakeChat });
    browser = new TestBrowser(hub.baseUrl, internet.fetch);
    claude = new SimulatedAiClient(AI_CLIENTS.find((c) => c.id === 'claude')!, hub.mcpUrl);
    google.signedIn = personal;
    await claude.connect(async (authorizationUrl) => {
      const consent = await signInWithGoogle(browser, authorizationUrl);
      const hidden = TestBrowser.hiddenInputs(await consent.text());
      const allowed = await browser.request('/oauth/authorize', { form: { ...hidden, decision: 'approve' } });
      return new URL(allowed.headers.get('location')!);
    });
    for (const user of [personal, work]) {
      google.signedIn = user;
      const link = await claude.call('manyplug_connect_account', { service: 'gmail' });
      const { response } = await browser.walk((link.structuredContent as { url: string }).url);
      expect(response.status).toBe(200);
    }
    const owner = await hub.services.db.query.users.findFirst({
      where: (u, { eq }) => eq(u.email, personal.email),
    });
    const [workspace] = await hub.services.users.ownedWorkspaces(owner!.id);
    const chat = await hub.services.accounts.create(workspace!.id, {
      connectorId: 'fakechat',
      label: 'Phone',
      credentials: {},
    });
    const start = Date.now() - 48 * 3_600_000;
    await hub.services.messaging.store.ingest(
      chat.id,
      Array.from({ length: 120 }, (_, n) => ({
        chat: {
          externalId: `c${n % 12}`,
          kind: n % 12 < 9 ? ('direct' as const) : ('group' as const),
          title: `Friend ${n % 12}`,
        },
        externalId: `m${n}`,
        direction: n % 3 === 0 ? ('out' as const) : ('in' as const),
        sentAt: new Date(start + n * 1_200_000),
        sender: { externalId: `u${n % 12}`, name: `Friend ${n % 12}` },
        // Mostly short replies; every tenth a forwarded article, every fifth a long note.
        text:
          n % 10 === 0
            ? `Forwarded: ${PERSONAL.join(' ')} `.repeat(6)
            : n % 5 === 0
              ? PERSONAL.join(' ')
              : 'Sounds good, see you then!',
      })),
    );
  }, 60_000);

  afterAll(async () => {
    console.info(`[ai-tokens]\n${sizes.map(([what, n]) => `  ${what.padEnd(22)} ${n}`).join('\n')}`);
    await claude?.close();
    await hub?.close();
  });

  /** The JSON inside an answer (third-party text comes between untrusted markers). */
  const json = (text: string) => JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));

  it('keeps the tool list and the instructions within their budgets', async () => {
    const list = await claude.mcp.listTools();
    listed = new Set(list.tools.map((t) => t.name));
    const tools = list.tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    expect(measure('tools/list', JSON.stringify(tools))).toBeLessThanOrEqual(DEFAULT_PROFILE.tokenBudget);
    const instructions = claude.mcp.getInstructions() ?? '';
    expect(instructions.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS_CHARS);
    expect(measure('instructions', instructions)).toBeLessThanOrEqual(BUDGET.instructions);
    expect(measure('list_accounts', await seen('manyplug_list_accounts'))).toBeLessThanOrEqual(
      BUDGET.list_accounts,
    );
  });

  it('finds the right tool for plain requests, with schemas that cost little', async () => {
    const top = async (query: string) =>
      (json(await seen('manyplug_search_tools', { query })).tools as Array<{ name: string }>)
        .slice(0, 3)
        .map((t) => t.name);
    expect(await top('unread emails')).toContain('gmail_search');
    expect(await top('read the chat with Friend 3')).toContain('fakechat_read_chat');
    expect(await top('reply to an email')).toContain('gmail_reply');
    const found = await seen('manyplug_search_tools', { query: 'send a message in a chat' });
    expect(found).not.toMatch(/"(min|max)(Length|Items)"/);
    expect(measure('search_tools', found)).toBeLessThanOrEqual(BUDGET.search_tools);
  });

  it('lists mail of both mailboxes compactly, every default-size page whole', async () => {
    const text = await seen('gmail_search');
    expect(measure('gmail_search', text)).toBeLessThanOrEqual(BUDGET.gmail_search);
    const { results } = json(text) as {
      results: Array<{ account: string; result: { messages: Array<{ to?: string }>; truncated?: unknown } }>;
    };
    // The right account on every page, nothing left out at the default size.
    expect(results.map((r) => r.account)).toEqual(['gmail', 'gmail_2']);
    for (const { result } of results) {
      expect(result.messages).toHaveLength(MAIL_PAGE);
      expect(result.truncated).toBeUndefined();
    }
    // A recipient that is only the mailbox itself says nothing; a list of people stays.
    const recipients = results.flatMap((r) => r.result.messages.map((m) => m.to));
    expect(recipients).not.toContain(personal.email);
    expect(recipients.filter(Boolean).length).toBeGreaterThan(0);
    const read = await seen('gmail_read', { account: 'gmail_2', id: work.mailbox.at(-1)!.id });
    expect(read).toContain(work.mailbox.at(-1)!.subject);
    expect(measure('gmail_read', read)).toBeLessThanOrEqual(BUDGET.gmail_read);
  });

  it('lists chats and messages compactly, and read_chat gives the whole text', async () => {
    const list = await seen('fakechat_list_chats');
    expect(measure('fakechat_list_chats', list)).toBeLessThanOrEqual(BUDGET.list_chats);
    const chats = json(list).chats as Array<{ id: string; title: string; last_message_at: string }>;
    expect(chats[0]!.last_message_at).toMatch(/T\d\d:\d\d:\d\dZ$/);

    await new Promise((resolve) => setTimeout(resolve, VISIBILITY_LAG_MS));
    const fresh = await seen('fakechat_whats_new', { since_hours: 72 });
    expect(measure('fakechat_whats_new', fresh)).toBeLessThanOrEqual(BUDGET.whats_new);
    const news = json(fresh) as { messages: Array<{ chat_id: string; text: string }>; note?: string };
    // A forwarded article is cut in the list, with how much was left out and where to read it.
    const cut = news.messages.find((m) => m.text.startsWith('Forwarded:'))!;
    expect(cut.text).toMatch(/… \[\+\d+ chars\]$/);
    expect(cut.text.length).toBeLessThan(LIST_TEXT_CHARS + 20);
    expect(news.note).toContain('read_chat');

    const found = await seen('fakechat_search', { query: 'contract' });
    expect(measure('fakechat_search', found)).toBeLessThanOrEqual(BUDGET.search);

    const read = await seen('fakechat_read_chat', { chat: cut.chat_id });
    expect(measure('fakechat_read_chat', read)).toBeLessThanOrEqual(BUDGET.read_chat);
    const history = json(read) as { chat: { id: string }; messages: Array<Record<string, unknown>> };
    expect(history.chat.id).toBe(cut.chat_id);
    // Under its chat a message carries no chat id and title of its own; long texts come whole.
    expect(history.messages.every((m) => !('chat_id' in m) && !('chat' in m))).toBe(true);
    expect(history.messages.some((m) => String(m.text).length > 1000)).toBe(true);
  });
});
