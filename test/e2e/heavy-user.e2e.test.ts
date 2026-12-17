import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mailSearch } from '../../src/connectors/builtin/email/capability.js';
import { HttpClient } from '../../src/connectors/http/client.js';
import { createBuiltinRegistry } from '../../src/connectors/index.js';
import { defineConnector } from '../../src/connectors/sdk.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from '../helpers.js';
import { AI_CLIENTS, SimulatedAiClient, serveClientDocuments } from './ai-clients.js';
import { FakeInternet } from './fake-internet.js';
import { FakeGoogle, type GmailMessage, type GoogleUser } from './fakes/google.js';
import { signInWithGoogle, textOf } from './journey.js';

/**
 * A heavy user, end to end against the fake internet: a Gmail mailbox of 100,000 messages next to
 * a work mailbox on another mail service. Claude pages through "search everywhere" (mail_search)
 * while new mail keeps arriving, and every page stays small, honest about what is left, and cheap
 * for the services.
 */
const BIG = 100_000;

interface WorkMail {
  id: string;
  from: string;
  subject: string;
  date: string;
}

/** A second mail service (pages by offset, newest first) so the unified mail_search appears. */
function workMailService(mailbox: WorkMail[]) {
  return new Hono().get('/messages', (c) => {
    const offset = Number(c.req.query('page') ?? 0) || 0;
    const limit = Number(c.req.query('limit') ?? 20);
    const sorted = [...mailbox].sort((a, b) => b.date.localeCompare(a.date));
    return c.json({
      messages: sorted.slice(offset, offset + limit),
      ...(offset + limit < sorted.length ? { next: String(offset + limit) } : {}),
    });
  });
}

const workmail = defineConnector({
  id: 'workmail',
  name: 'Work Mail',
  description: 'A test mail service',
  version: '1.0.0',
  config: z.object({}),
  actions: (action) => [
    action({
      name: 'search',
      title: 'Search mail',
      description: 'Finds messages, newest first.',
      input: z.object({
        query: z.string().default(''),
        limit: z.number().int().min(1).max(50).default(20),
        cursor: z.string().optional(),
      }),
      hints: { readOnly: true },
      capability: mailSearch((input) => ({ query: input.query ?? '', limit: input.limit })),
      run: async ({ limit, cursor }, ctx) => {
        const { data } = await new HttpClient(ctx, { baseUrl: 'https://mail.work.example' }).get<{
          messages: WorkMail[];
          next?: string;
        }>('messages', { limit, ...(cursor ? { page: cursor } : {}) });
        return { messages: data.messages, ...(data.next ? { nextCursor: data.next } : {}) };
      },
    }),
  ],
});

describe('a heavy user: a 100k mailbox', () => {
  let hub: TestHub;
  let internet: FakeInternet;
  let google: FakeGoogle;
  let browser: TestBrowser;
  let claude: SimulatedAiClient;
  let big: GoogleUser;
  let workbox: WorkMail[];

  const workMail = (n: number, at: number): WorkMail => ({
    id: `w${n}`,
    from: `Colleague ${n % 40} <c${n % 40}@work.example>`,
    subject: `Ticket ${n}`,
    date: new Date(at).toISOString(),
  });
  const mail = (n: number, at: number, who: string): Omit<GmailMessage, 'id' | 'threadId'> => ({
    from: `Sender ${n % 500} <s${n % 500}@${who}.example>`,
    to: 'me@example.com',
    subject: `Report ${n}`,
    body: `Weekly numbers ${n}. `.repeat(20),
    date: new Date(at).toISOString(),
    labels: ['INBOX'],
  });

  beforeAll(async () => {
    await resetDatabase();
    internet = new FakeInternet();
    google = new FakeGoogle().install(internet);
    serveClientDocuments(internet);
    const start = Date.UTC(2024, 0, 1);
    // One message every ~10 minutes over two years; a few share the same second.
    big = google.addUser({
      email: 'heavy@gmail.com',
      mailbox: Array.from({ length: BIG }, (_, n) => mail(n, start + Math.floor(n / 3) * 1_800_000, 'big')),
    });
    workbox = Array.from({ length: 300 }, (_, n) => workMail(n, start + n * 86_400_000));
    internet.serve('mail.work.example', workMailService(workbox).fetch);
    hub = await startTestHub({
      internet,
      seed: false,
      env: google.env,
      connectors: (deps) => createBuiltinRegistry(deps).register(workmail),
    });
    browser = new TestBrowser(hub.baseUrl, internet.fetch);
    claude = new SimulatedAiClient(AI_CLIENTS.find((c) => c.id === 'claude')!, hub.mcpUrl);
    google.signedIn = big;
    await claude.connect(async (authorizationUrl) => {
      const consent = await signInWithGoogle(browser, authorizationUrl);
      const hidden = TestBrowser.hiddenInputs(await consent.text());
      const allowed = await browser.request('/oauth/authorize', { form: { ...hidden, decision: 'approve' } });
      return new URL(allowed.headers.get('location')!);
    });
    const link = await claude.call('manyplug_connect_account', { service: 'gmail', label: 'Heavy' });
    const { response } = await browser.walk((link.structuredContent as { url: string }).url);
    expect(response.status).toBe(200);
    const user = await hub.services.db.query.users.findFirst({
      where: (u, { eq }) => eq(u.email, big.email),
    });
    const [workspace] = await hub.services.users.ownedWorkspaces(user!.id);
    await hub.services.accounts.create(workspace!.id, {
      connectorId: 'workmail',
      label: 'Work',
      credentials: {},
    });
  }, 60_000);

  afterAll(async () => {
    await claude?.close();
    await hub?.close();
  });

  const search = async (args: Record<string, unknown>) => {
    const result = await claude.call('mail_search', args);
    expect(result.isError, textOf(result)).toBeFalsy();
    const text = textOf(result);
    const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as {
      items: Array<{ id: string; account: string; date: string }>;
      nextCursor?: string;
      hint?: string;
    };
    return { json, text };
  };

  it('pages through both mailboxes in one order while new mail arrives, without repeats or gaps', async () => {
    const seen: Array<{ id: string; date: string }> = [];
    let cursor: string | undefined;
    google.gmailCalls.clear();
    const started = performance.now();
    for (let page = 0; page < 12; page++) {
      const { json } = await search({ limit: 25, ...(cursor ? { cursor } : {}) });
      expect(json.items.length).toBeGreaterThan(0);
      seen.push(...json.items);
      // A 100k mailbox always has more: the result says so and how to get it.
      expect(json.nextCursor).toBeDefined();
      expect(json.hint).toMatch(/call again with the same arguments and this cursor/);
      cursor = json.nextCursor;
      // New mail in both mailboxes before Claude asks for the next page.
      const now = Date.now() + page * 1000;
      google.deliver(big, mail(BIG + page, now, 'big'), mail(BIG + page + 50, now, 'big'));
      workbox.push(workMail(1000 + page, now));
    }
    const elapsed = performance.now() - started;
    const ids = seen.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    // Newest first across both mailboxes, and nothing that arrived mid-listing slipped in.
    const times = seen.map((m) => Date.parse(m.date));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const delivered = new Set([...big.mailbox.slice(BIG), ...workbox.slice(300)].map((m) => m.id));
    expect(ids.filter((id) => delivered.has(id))).toEqual([]);
    // No gaps: exactly the newest messages of the union at the start, in that order.
    const union = [...big.mailbox.slice(0, BIG), ...workbox.slice(0, 300)]
      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
      .slice(0, ids.length);
    expect(new Set(ids)).toEqual(new Set(union.map((m) => m.id)));
    // Cheap for Google: a list request or two per mailbox and page, metadata only for what is shown
    // (plus the page a mailbox fetched ahead).
    expect(google.gmailCalls.get('messages')!).toBeLessThanOrEqual(12 * 2);
    expect(google.gmailCalls.get('messages/:id')!).toBeLessThanOrEqual(12 * 2 * 25);
    expect(elapsed / 12).toBeLessThan(1500);
  });

  it('keeps each page within the size budget, and the cursor continues after what was kept', async () => {
    const { json, text } = await search({ limit: 50 });
    expect(text.length).toBeLessThan(60_000);
    expect(json.nextCursor).toBeDefined();
    const next = await search({ limit: 50, cursor: json.nextCursor });
    const first = new Set(json.items.map((m) => m.id));
    expect(next.json.items.some((m) => first.has(m.id))).toBe(false);
    expect(Date.parse(next.json.items[0]!.date)).toBeLessThanOrEqual(Date.parse(json.items.at(-1)!.date));
  });

  it('opens an email with a 25 MB attachment without downloading the attachment', async () => {
    const [video] = google.deliver(big, {
      ...mail(BIG + 500, Date.now(), 'big'),
      subject: 'Recording of the all-hands',
      attachments: [{ filename: 'all-hands.mp4', mimeType: 'video/mp4', size: 25 * 1024 * 1024 }],
    });
    internet.clear();
    const result = await claude.call('gmail_read', { id: video!.id });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(textOf(result)).toContain('all-hands.mp4');
    expect(textOf(result)).toContain(String(25 * 1024 * 1024));
    const formats = internet.requestsTo('gmail.googleapis.com').map((r) => r.url.searchParams.get('format'));
    expect(formats).not.toContain('raw');
  });

  it('refuses a cursor from another search instead of answering the wrong page', async () => {
    const { json } = await search({ query: 'numbers', limit: 5 });
    const result = await claude.call('mail_search', { query: 'other', limit: 5, cursor: json.nextCursor });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/other arguments/);
  });
});
