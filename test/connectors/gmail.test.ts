import { simpleParser } from 'mailparser';
import { describe, expect, it } from 'vitest';
import gmail from '../../src/connectors/builtin/gmail.js';
import { fakeRoutes, json, type RecordedRequest, testAccount } from './harness.js';

const B = '/gmail/v1/users/me';
const original = [
  'From: Ivan <ivan@example.test>',
  'To: me@gmail.com, team@example.test',
  'Cc: boss@example.test',
  'Subject: Contract',
  'Message-ID: <c1@example.test>',
  'Date: Mon, 02 Nov 2026 10:00:00 +0000',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Please sign &amp; return.</p><blockquote>old</blockquote>',
].join('\r\n');

/** `original` in Gmail's full format: every part, but no attachment bytes. */
const full = {
  id: 'm1',
  threadId: 't-m1',
  labelIds: ['INBOX', 'UNREAD'],
  internalDate: '1793613600000',
  payload: {
    mimeType: 'text/html',
    headers: original
      .split('\r\n\r\n')[0]!
      .split('\r\n')
      .map((line) => ({ name: line.slice(0, line.indexOf(':')), value: line.slice(line.indexOf(':') + 2) })),
    body: { size: 60, data: Buffer.from(original.split('\r\n\r\n')[1]!).toString('base64url') },
  },
};

const meta = (id: string, labels: string[]) => ({
  id,
  threadId: `t-${id}`,
  labelIds: labels,
  snippet: 'Please sign &amp; return &#39;today&#39;',
  internalDate: '1793613600000',
  payload: {
    headers: [
      { name: 'From', value: 'Ivan <ivan@example.test>' },
      { name: 'Subject', value: 'Contract' },
      { name: 'Date', value: 'Mon, 02 Nov 2026 10:00:00 +0000' },
    ],
    parts: [{ filename: '' }, { filename: 'contract.pdf' }],
  },
});

function setup() {
  const service = fakeRoutes({
    [`GET ${B}/profile`]: { emailAddress: 'me@gmail.com', messagesTotal: 10 },
    [`GET ${B}/messages`]: {
      messages: [
        { id: 'm1', threadId: 't-m1' },
        { id: 'm2', threadId: 't-m2' },
      ],
      nextPageToken: 'p2',
      resultSizeEstimate: 42,
    },
    [`GET ${B}/messages/m1`]: (req: RecordedRequest) =>
      req.url.searchParams.get('format') === 'raw'
        ? json({
            id: 'm1',
            threadId: 't-m1',
            labelIds: ['INBOX', 'UNREAD'],
            raw: Buffer.from(original).toString('base64url'),
          })
        : req.url.searchParams.get('format') === 'full'
          ? json(full)
          : json(meta('m1', ['INBOX', 'UNREAD'])),
    [`GET ${B}/messages/m2`]: meta('m2', ['INBOX', 'STARRED']),
    [`POST ${B}/messages/send`]: (req: RecordedRequest) =>
      json({ id: 'sent1', threadId: JSON.parse(req.body!).threadId ?? 'new' }),
    [`GET ${B}/labels`]: {
      labels: [
        { id: 'INBOX', name: 'INBOX', type: 'system' },
        { id: 'Label_7', name: 'Clients', type: 'user' },
      ],
    },
    [`POST ${B}/messages/batchModify`]: () => new Response(null, { status: 204 }),
    [`POST ${B}/drafts`]: { id: 'd1', message: { id: 'dm1' } },
  });
  return { service, acc: testAccount(gmail, { fetch: service.fetch, oauth: { accessToken: 'ya29.token' } }) };
}

const sentRaw = async (req: RecordedRequest) =>
  simpleParser(Buffer.from(JSON.parse(req.body!).raw ?? JSON.parse(req.body!).message.raw, 'base64url'));

describe('gmail', () => {
  it('cleans marketing previews: no invisible padding, one line of at most 200 characters', async () => {
    // As Gmail returns a newsletter's snippet: the preheader, then a padding of invisible characters.
    const padding = '\u034F\u00A0\u200C\u00A0\u034F\u00A0\u200C\u00A0\uFEFF\u200D'.repeat(30);
    const snippet = `Last chance: 30% off ends tonight${padding}Shop now &gt; ${'New arrivals every week. '.repeat(12)}`;
    const service = fakeRoutes({
      [`GET ${B}/messages`]: { messages: [{ id: 'n1', threadId: 't-n1' }] },
      [`GET ${B}/messages/n1`]: {
        ...meta('n1', ['INBOX']),
        snippet,
        payload: {
          headers: [
            { name: 'From', value: 'Shop\u200C <news@shop.example>' },
            { name: 'Subject', value: '\u034FSale\u00A0\u00A0today' },
          ],
        },
      },
    });
    const acc = testAccount(gmail, { fetch: service.fetch, oauth: { accessToken: 'ya29.token' } });
    const { messages } = (await acc.run('search', {})) as { messages: Record<string, string>[] };
    const [first] = messages as unknown as [{ snippet: string; from: string; subject: string }];
    expect(first.snippet.startsWith('Last chance: 30% off ends tonight Shop now > New arrivals')).toBe(true);
    expect(first.snippet.length).toBeLessThanOrEqual(200);
    expect(first.snippet).not.toMatch(/͏|‌|‍|﻿| |\s{2}/);
    expect(first.from).toBe('Shop <news@shop.example>');
    expect(first.subject).toBe('Sale today');
  });

  it('marks mail sent to many (list headers, Gmail tabs) and maps folder roles to Gmail', async () => {
    const withHeaders = (id: string, labels: string[], extra: Array<{ name: string; value: string }>) => ({
      ...meta(id, labels),
      payload: { headers: [...meta(id, labels).payload.headers, ...extra] },
    });
    const service = fakeRoutes({
      [`GET ${B}/messages`]: {
        messages: ['p1', 'p2', 'p3', 'p4'].map((id) => ({ id, threadId: `t-${id}` })),
      },
      [`GET ${B}/messages/p1`]: withHeaders(
        'p1',
        ['INBOX'],
        [{ name: 'List-Unsubscribe', value: '<mailto:u@x>' }],
      ),
      [`GET ${B}/messages/p2`]: withHeaders('p2', ['INBOX', 'CATEGORY_UPDATES'], []),
      [`GET ${B}/messages/p3`]: withHeaders(
        'p3',
        ['INBOX'],
        [{ name: 'Auto-Submitted', value: 'auto-replied' }],
      ),
      [`GET ${B}/messages/p4`]: withHeaders('p4', ['INBOX'], [{ name: 'Auto-Submitted', value: 'no' }]),
    });
    const acc = testAccount(gmail, { fetch: service.fetch, oauth: { accessToken: 'ya29.token' } });
    const { messages } = (await acc.run('search', {})) as { messages: Array<{ id: string; bulk?: boolean }> };
    expect(messages.map((m) => [m.id, Boolean(m.bulk)])).toEqual([
      ['p1', true],
      ['p2', true],
      ['p3', true],
      ['p4', false],
    ]);
    const search = gmail.actions.find((a) => a.name === 'search')!;
    const binding = (Array.isArray(search.capability) ? search.capability[0] : search.capability) as {
      mapInput: (input: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(binding.mapInput({ folder: 'junk', limit: 5 })).toMatchObject({ query: 'in:spam' });
    expect(binding.mapInput({ folder: 'inbox', limit: 5 })).toMatchObject({ query: 'in:inbox' });
  });

  it('needs an OAuth connection', async () => {
    const acc = testAccount(gmail, {});
    await expect(acc.run('search', {})).rejects.toMatchObject({ kind: 'auth' });
  });

  it('searches with snippets from metadata requests', async () => {
    const { acc, service } = setup();
    expect(await gmail.test!(acc.ctx as never)).toMatchObject({ identity: 'me@gmail.com' });
    const result = (await acc.run('search', { query: 'from:ivan', limit: 2 })) as {
      messages: Record<string, unknown>[];
      nextCursor?: string;
    };
    expect(result.nextCursor).toBe('p2');
    expect(result.messages[0]).toEqual({
      id: 'm1',
      threadId: 't-m1',
      date: '2026-11-02T10:00:00Z',
      from: 'Ivan <ivan@example.test>',
      subject: 'Contract',
      snippet: "Please sign & return 'today'",
      unread: true,
      attachments: true,
    });
    expect(result.messages[1]).toMatchObject({ id: 'm2', starred: true });
    const metaCall = service.calls.find((c) => c.url.pathname.endsWith('/m2'))!;
    expect(metaCall.url.searchParams.getAll('metadataHeaders')).toEqual([
      'From',
      'To',
      'Subject',
      'Date',
      'List-Unsubscribe',
      'Precedence',
      'Auto-Submitted',
    ]);
    expect(metaCall.headers.get('authorization')).toBe('Bearer ya29.token');
  });

  it('reads HTML mail as text', async () => {
    const { acc } = setup();
    const message = (await acc.run('read', { id: 'm1' })) as Record<string, unknown>;
    expect(message).toMatchObject({
      id: 'm1',
      threadId: 't-m1',
      subject: 'Contract',
      unread: true,
      from: 'Ivan <ivan@example.test>',
    });
    expect(message.text).toContain('Please sign & return.');
  });

  it('reads a message with a big attachment without downloading it, in the text part’s charset', async () => {
    const service = fakeRoutes({
      [`GET ${B}/messages/big`]: {
        id: 'big',
        threadId: 't-big',
        labelIds: ['INBOX'],
        sizeEstimate: 27_000_000,
        payload: {
          mimeType: 'multipart/mixed',
          headers: [
            { name: 'From', value: 'Олег <oleg@example.test>' },
            { name: 'Subject', value: 'Видео с презентации' },
            { name: 'Date', value: 'Mon, 02 Nov 2026 10:00:00 +0000' },
          ],
          parts: [
            {
              mimeType: 'multipart/alternative',
              parts: [
                {
                  mimeType: 'text/plain',
                  headers: [{ name: 'Content-Type', value: 'text/plain; charset="windows-1251"' }],
                  // "Смотри файл" in windows-1251.
                  body: {
                    size: 11,
                    data: Buffer.from([
                      0xd1, 0xec, 0xee, 0xf2, 0xf0, 0xe8, 0x20, 0xf4, 0xe0, 0xe9, 0xeb,
                    ]).toString('base64url'),
                  },
                },
                {
                  mimeType: 'text/html',
                  body: { size: 30, data: Buffer.from('<p>ignored</p>').toString('base64url') },
                },
              ],
            },
            {
              mimeType: 'video/mp4',
              filename: 'talk.mp4',
              body: { size: 20_971_520, attachmentId: 'ANGjdJ' },
            },
          ],
        },
      },
    });
    const acc = testAccount(gmail, { fetch: service.fetch, oauth: { accessToken: 'ya29.token' } });
    const message = (await acc.run('read', { id: 'big' })) as Record<string, unknown>;
    expect(message).toMatchObject({
      from: 'Олег <oleg@example.test>',
      subject: 'Видео с презентации',
      text: 'Смотри файл',
      attachments: [{ filename: 'talk.mp4', contentType: 'video/mp4', size: 20_971_520 }],
    });
    expect(service.calls.map((c) => c.url.searchParams.get('format'))).toEqual(['full']);
  });

  it('replies to all in the thread without copying yourself', async () => {
    const { acc, service } = setup();
    const result = (await acc.run('reply', { id: 'm1', body: 'Signed.', replyAll: true })) as Record<
      string,
      unknown
    >;
    expect(result).toMatchObject({
      sent: true,
      threadId: 't-m1',
      to: ['Ivan <ivan@example.test>'],
      cc: ['team@example.test', 'boss@example.test'],
    });
    const mail = await sentRaw(service.calls.at(-1)!);
    expect(mail.subject).toBe('Re: Contract');
    expect(mail.inReplyTo).toBe('<c1@example.test>');
  });

  it('archives, marks read and labels by name in one batch', async () => {
    const { acc, service } = setup();
    await acc.run('modify', { ids: ['m1', 'm2'], read: true, archive: true, addLabels: ['clients'] });
    expect(JSON.parse(service.calls.at(-1)!.body!)).toEqual({
      ids: ['m1', 'm2'],
      addLabelIds: ['Label_7'],
      removeLabelIds: ['UNREAD', 'INBOX'],
    });
    await expect(acc.run('modify', { ids: ['m1'], addLabels: ['Nope'] })).rejects.toMatchObject({
      kind: 'invalid_input',
    });
  });

  it('creates a reply draft in the thread', async () => {
    const { acc, service } = setup();
    expect(await acc.run('create_draft', { body: 'Draft reply', replyToId: 'm1' })).toEqual({
      draftId: 'd1',
      messageId: 'dm1',
    });
    const body = JSON.parse(service.calls.at(-1)!.body!);
    expect(body.message.threadId).toBe('t-m1');
    const mail = await sentRaw(service.calls.at(-1)!);
    expect(mail.to && !Array.isArray(mail.to) ? mail.to.text : '').toContain('ivan@example.test');
  });
});

/**
 * The mail feed the hub watches mailboxes with (Gmail's history): only new inbox mail, oldest first,
 * a burst cut into reads that resume where the last one stopped, and an expired position told apart.
 */
describe('gmail mail feed', () => {
  const feed = gmail.mailFeed!;
  const added = (id: string, labels: string[]) => ({
    message: { id, threadId: `t-${id}`, labelIds: labels },
  });

  function feedService(
    history: (req: RecordedRequest) => Response | object,
    messages: Record<string, string[] | null> = {},
  ) {
    const routes: Record<string, unknown> = {
      [`GET ${B}/profile`]: { emailAddress: 'me@gmail.com', historyId: '5000' },
      [`GET ${B}/history`]: (req: RecordedRequest) => {
        const answer = history(req);
        return answer instanceof Response ? answer : json(answer);
      },
    };
    for (const [id, labels] of Object.entries(messages))
      routes[`GET ${B}/messages/${id}`] = labels
        ? meta(id, labels)
        : () => json({ error: { code: 404, message: 'Requested entity was not found.' } }, { status: 404 });
    const service = fakeRoutes(routes as never);
    return {
      service,
      acc: testAccount(gmail, { fetch: service.fetch, oauth: { accessToken: 'ya29.token' } }),
    };
  }

  it('starts at the history id of the profile', async () => {
    const { acc } = feedService(() => ({}));
    expect(await feed.position(acc.ctx as never)).toBe('5000');
  });

  it('returns new inbox mail once, skips drafts, sent and deleted mail, and moves to the mailbox end', async () => {
    const { service, acc } = feedService(
      () => ({
        history: [
          { id: '5001', messagesAdded: [added('a1', ['INBOX', 'UNREAD'])] },
          { id: '5002', messagesAdded: [added('d1', ['DRAFT'])] },
          { id: '5003', messagesAdded: [added('s1', ['SENT'])] },
          { id: '5004', messagesAdded: [added('a1', ['INBOX']), added('gone', ['INBOX'])] },
          { id: '5005', messagesAdded: [added('j1', ['SPAM'])] },
        ],
        historyId: '5010',
      }),
      { a1: ['INBOX', 'UNREAD'], gone: null, j1: ['SPAM'] },
    );
    const page = await feed.changes(acc.ctx as never, { position: '5000', limit: 50, spam: false });
    expect(page).toEqual({
      items: [
        expect.objectContaining({
          id: 'a1',
          folder: 'inbox',
          from: 'Ivan <ivan@example.test>',
          subject: 'Contract',
        }),
      ],
      position: '5010',
      more: false,
    });
    const historyCall = service.calls.find((c) => c.url.pathname.endsWith('/history'))!;
    expect(Object.fromEntries(historyCall.url.searchParams)).toMatchObject({
      startHistoryId: '5000',
      historyTypes: 'messageAdded',
      labelId: 'INBOX',
    });
    // Only messages that are new inbox mail cost a metadata request.
    expect(
      service.calls.filter((c) => c.url.pathname.includes('/messages/')).map((c) => c.url.pathname),
    ).toEqual([`${B}/messages/a1`, `${B}/messages/gone`]);
  });

  it('reads all labels for spam and tags spam as junk', async () => {
    const { service, acc } = feedService(
      () => ({
        history: [
          { id: '5001', messagesAdded: [added('j1', ['SPAM'])] },
          { id: '5002', messagesAdded: [added('a1', ['INBOX'])] },
        ],
        historyId: '5002',
      }),
      { a1: ['INBOX'], j1: ['SPAM'] },
    );
    const page = await feed.changes(acc.ctx as never, { position: '5000', limit: 50, spam: true });
    expect(page.expired).toBeFalsy();
    if (page.expired) return;
    expect(page.items.map((i) => [i.id, i.folder])).toEqual([
      ['j1', 'junk'],
      ['a1', 'inbox'],
    ]);
    expect(
      service.calls.find((c) => c.url.pathname.endsWith('/history'))!.url.searchParams.has('labelId'),
    ).toBe(false);
  });

  it('cuts a burst at the limit and resumes right after the last record it took', async () => {
    const records = Array.from({ length: 8 }, (_, i) => ({
      id: String(5001 + i),
      messagesAdded: [added(`b${i}`, ['INBOX'])],
    }));
    const messages = Object.fromEntries(records.map((_, i) => [`b${i}`, ['INBOX']]));
    const { acc } = feedService(
      (req) => ({
        history: records.filter((r) => Number(r.id) > Number(req.url.searchParams.get('startHistoryId'))),
        historyId: '5008',
      }),
      messages,
    );
    const first = await feed.changes(acc.ctx as never, { position: '5000', limit: 3, spam: false });
    if (first.expired) throw new Error('expired');
    expect(first.items.map((i) => i.id)).toEqual(['b0', 'b1', 'b2']);
    expect(first).toMatchObject({ position: '5003', more: true });
    const second = await feed.changes(acc.ctx as never, { position: first.position, limit: 10, spam: false });
    if (second.expired) throw new Error('expired');
    expect(second.items.map((i) => i.id)).toEqual(['b3', 'b4', 'b5', 'b6', 'b7']);
    expect(second).toMatchObject({ position: '5008', more: false });
  });

  it('follows history pages, and stops after a few with the rest left for the next read', async () => {
    let pages = 0;
    const { acc } = feedService((req) => {
      pages += 1;
      const n = Number(req.url.searchParams.get('pageToken') ?? 0);
      return { history: [{ id: String(6000 + n) }], nextPageToken: String(n + 1), historyId: '9999' };
    });
    const page = await feed.changes(acc.ctx as never, { position: '5000', limit: 50, spam: false });
    expect(pages).toBe(5);
    expect(page).toEqual({ items: [], position: '6004', more: true });
  });

  it('says the position expired when Gmail no longer keeps that history (404) or rejects it (400)', async () => {
    for (const status of [404, 400]) {
      const { acc } = feedService(() =>
        json({ error: { code: status, message: 'Requested entity was not found.' } }, { status }),
      );
      expect(await feed.changes(acc.ctx as never, { position: '1', limit: 50, spam: false })).toEqual({
        expired: true,
      });
    }
  });

  it('passes on other failures (a revoked sign-in, an outage)', async () => {
    const { acc } = feedService(() =>
      json({ error: { code: 500, message: 'Backend Error' } }, { status: 500 }),
    );
    await expect(
      feed.changes(acc.ctx as never, { position: '1', limit: 50, spam: false }),
    ).rejects.toMatchObject({
      kind: 'upstream',
    });
  });
});
