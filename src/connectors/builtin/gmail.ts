import type Mail from 'nodemailer/lib/mailer/index.js';
import { z } from 'zod';
import { HttpClient } from '../http/client.js';
import {
  type AccountContext,
  ConnectorError,
  defineConnector,
  type MailFeedItem,
  type MailFeedSpec,
  requireOAuth,
} from '../sdk.js';
import { cleanLine, htmlToText, snippetText } from '../shape.js';
import { MAIL_PAGE, mailRead, mailSearch, mailSend, quoted } from './email/capability.js';
import {
  Addresses,
  addressObject,
  buildForward,
  buildReply,
  composeMessage,
  isoDate,
  type MailContent,
  parseRaw,
  ReadOptions,
  readResult,
  threadingHeaders,
} from './email/message.js';
import { mapLimit } from './shared/concurrency.js';

/**
 * Gmail API over OAuth (Google). Search uses Gmail's own query syntax, results come with snippets
 * from one metadata request per message (run in parallel), full messages are parsed from the raw
 * source with the same code as IMAP mail.
 */

type Ctx = AccountContext<Record<string, never>, Record<string, never>>;

const api = (ctx: Ctx) => {
  requireOAuth(ctx);
  return new HttpClient(ctx, {
    baseUrl: 'https://gmail.googleapis.com/gmail/v1/users/me',
    errorMessagePaths: ['error.message'],
  });
};

interface GmailHeader {
  name: string;
  value: string;
}

/** One MIME part in Gmail's `full` format: attachment bytes stay on Gmail (`attachmentId`). */
interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}

interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  sizeEstimate?: number;
  raw?: string;
  payload?: GmailPart;
}

const header = (message: GmailMessage, name: string) =>
  message.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };
/** Gmail snippets are HTML-escaped and, in marketing mail, padded with invisible characters. */
const cleanSnippet = (snippet: string | undefined) =>
  snippetText((snippet ?? '').replace(/&(amp|lt|gt|quot|#39|apos);/g, (_m, e: string) => ENTITIES[e] ?? _m));

function hasAttachments(message: GmailMessage): boolean {
  const visit = (parts: GmailPart[] | undefined): boolean =>
    (parts ?? []).some((p) => Boolean(p.filename) || visit(p.parts));
  return visit(message.payload?.parts);
}

const SUMMARY_HEADERS = ['From', 'To', 'Subject', 'Date', 'List-Unsubscribe', 'Precedence', 'Auto-Submitted'];
/** Gmail's own tabs for mail sent to many (Promotions, Social, Updates, Forums). */
const BULK_LABELS = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'];
/** Folder roles other mail connectors take, in Gmail's words. */
const GMAIL_FOLDERS: Record<string, string> = { junk: 'spam', trash: 'trash', sent: 'sent', inbox: 'inbox' };

/** Newsletters, notifications and automatic mail: list headers, bulk precedence or a Gmail tab. */
function isBulk(message: GmailMessage, labels: string[]): boolean {
  if (labels.some((l) => BULK_LABELS.includes(l))) return true;
  if (header(message, 'List-Unsubscribe')) return true;
  const precedence = header(message, 'Precedence')?.toLowerCase();
  if (precedence === 'bulk' || precedence === 'list' || precedence === 'junk') return true;
  const auto = header(message, 'Auto-Submitted')?.toLowerCase();
  return Boolean(auto && auto !== 'no');
}

/** Whether a To header names only the mailbox itself (`me@x` or `Me <me@x>`): nothing to tell the AI. */
function onlyTo(to: string, own: string | undefined): boolean {
  if (!own || to.includes(',')) return false;
  const address = /<([^>]+)>/.exec(to)?.[1] ?? to;
  return address.trim().toLowerCase() === own.toLowerCase();
}

/**
 * One line of a search result. Fields that say nothing are left out, since the AI reads every
 * line: the thread id when the message starts its own thread (Gmail then gives it the message id),
 * and the recipient when it is only the mailbox itself (`own`, the account's address).
 */
function summary(message: GmailMessage, own?: string) {
  const to = cleanLine(header(message, 'To') ?? '');
  const date = isoDate(message.internalDate ? Number(message.internalDate) : header(message, 'Date'));
  const labels = message.labelIds ?? [];
  return {
    id: message.id,
    ...(message.threadId && message.threadId !== message.id ? { threadId: message.threadId } : {}),
    ...(date ? { date } : {}),
    from: cleanLine(header(message, 'From') ?? ''),
    ...(to && !onlyTo(to, own) ? { to } : {}),
    subject: cleanLine(header(message, 'Subject') ?? '') || '(no subject)',
    snippet: cleanSnippet(message.snippet),
    ...(labels.includes('UNREAD') ? { unread: true } : {}),
    ...(labels.includes('STARRED') ? { starred: true } : {}),
    ...(hasAttachments(message) ? { attachments: true } : {}),
    ...(isBulk(message, labels) ? { bulk: true } : {}),
  };
}

/**
 * A message for reading or replying, from Gmail's `full` format: headers, text parts and the list
 * of attachments, without their bytes. (The raw source carries every attachment: a 20 MB file
 * cost ~160 MB of memory to read one email.)
 */
async function getContent(ctx: Ctx, id: string): Promise<{ message: GmailMessage; content: MailContent }> {
  const { data } = await api(ctx).get<GmailMessage>(`messages/${encodeURIComponent(id)}`, { format: 'full' });
  if (!data.payload) throw new ConnectorError('not_found', `Message ${id} has no content`);
  return { message: data, content: mailContent(data) };
}

function mailContent(message: GmailMessage): MailContent {
  const get = (name: string) => header(message, name);
  let plain: GmailPart | undefined;
  let html: GmailPart | undefined;
  const attachments: MailContent['attachments'][number][] = [];
  const visit = (part: GmailPart) => {
    const type = (part.mimeType ?? '').toLowerCase();
    if (part.filename || type === 'message/rfc822') {
      attachments.push({
        filename: part.filename || 'message.eml',
        contentType: type || 'application/octet-stream',
        size: part.body?.size ?? 0,
      });
      return;
    }
    if (type === 'text/plain' && !plain) plain = part;
    else if (type === 'text/html' && !html) html = part;
    for (const child of part.parts ?? []) visit(child);
  };
  visit(message.payload ?? {});
  const text = plain ? partText(plain) : html ? htmlToText(partText(html)) : '';
  const date = get('Date') ? new Date(get('Date')!) : undefined;
  const references = get('References')?.match(/<[^<>]+>/g) ?? undefined;
  return {
    from: addressObject(get('From')),
    to: addressObject(get('To')),
    cc: addressObject(get('Cc')),
    replyTo: addressObject(get('Reply-To')),
    subject: get('Subject'),
    date:
      date && !Number.isNaN(date.getTime())
        ? date
        : message.internalDate
          ? new Date(Number(message.internalDate))
          : undefined,
    messageId: get('Message-ID')?.trim(),
    ...(references ? { references } : {}),
    text,
    attachments,
  };
}

/** A text part's content in its own charset (Gmail sends it decoded from base64/quoted-printable). */
function partText(part: GmailPart): string {
  const bytes = Buffer.from(part.body?.data ?? '', 'base64url');
  const type = part.headers?.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  const charset = /charset="?([^";\s]+)/i.exec(type)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

async function getRaw(ctx: Ctx, id: string): Promise<{ message: GmailMessage; raw: Buffer }> {
  const { data } = await api(ctx).get<GmailMessage>(`messages/${encodeURIComponent(id)}`, { format: 'raw' });
  if (!data.raw) throw new ConnectorError('not_found', `Message ${id} has no content`);
  return { message: data, raw: Buffer.from(data.raw, 'base64url') };
}

async function sendMessage(ctx: Ctx, mail: Mail.Options, threadId?: string) {
  const raw = await composeMessage(mail);
  const { data } = await api(ctx).post<GmailMessage>('messages/send', {
    raw: raw.toString('base64url'),
    ...(threadId ? { threadId } : {}),
  });
  return { sent: true, id: data.id, threadId: data.threadId };
}

// Label names → ids, cached per account (system labels keep their names as ids).
const labelCache = new Map<string, { at: number; labels: { id: string; name: string; type: string }[] }>();

async function labels(ctx: Ctx, fresh = false) {
  const cached = labelCache.get(ctx.account.id);
  if (!fresh && cached && Date.now() - cached.at < 5 * 60_000) return cached.labels;
  const { data } = await api(ctx).get<{ labels: { id: string; name: string; type: string }[] }>('labels');
  labelCache.set(ctx.account.id, { at: Date.now(), labels: data.labels });
  return data.labels;
}

async function labelIds(ctx: Ctx, names: string[]): Promise<string[]> {
  if (!names.length) return [];
  const all = await labels(ctx);
  return names.map((name) => {
    const found = all.find((l) => l.id === name || l.name.toLowerCase() === name.toLowerCase());
    if (!found) throw new ConnectorError('invalid_input', `Unknown label "${name}". Use gmail_list_labels.`);
    return found.id;
  });
}

interface GmailHistory {
  history?: Array<{
    id: string;
    messagesAdded?: Array<{ message: { id: string; threadId?: string; labelIds?: string[] } }>;
  }>;
  nextPageToken?: string;
  historyId?: string;
}

/** History pages one feed read goes through at most (records per page: Gmail's maximum is 500). */
const FEED_PAGES = 5;
const FEED_PAGE_SIZE = 200;

/**
 * New mail through Gmail's history (`users.history.list`, 2 quota units a page): a quiet mailbox
 * costs one request, and only messages added since the last position are fetched (metadata, 5
 * units each). Gmail keeps history for about a week, sometimes less; an older position answers 404
 * and the hub searches by date once. Drafts and the user's own sent mail are not new mail.
 */
const gmailFeed: MailFeedSpec<Record<string, never>, Record<string, never>> = {
  async position(ctx) {
    const { data } = await api(ctx).get<{ historyId?: string }>('profile');
    if (!data.historyId) throw new ConnectorError('upstream', 'Gmail did not say where its history ends');
    return data.historyId;
  },
  async changes(ctx, { position, limit, spam }) {
    const client = api(ctx);
    const added: Array<{ id: string; folder: MailFeedItem['folder'] }> = [];
    const taken = new Set<string>();
    let next = position;
    let pageToken: string | undefined;
    let more = false;
    pages: for (let page = 0; ; page += 1) {
      let data: GmailHistory;
      try {
        ({ data } = await client.get<GmailHistory>('history', {
          startHistoryId: position,
          historyTypes: 'messageAdded',
          maxResults: FEED_PAGE_SIZE,
          // Without spam, Gmail leaves out everything that is not in the inbox (drafts, sent mail).
          ...(spam ? {} : { labelId: 'INBOX' }),
          ...(pageToken ? { pageToken } : {}),
        }));
      } catch (error) {
        // A position Gmail no longer keeps (404) or never gave (400): start again from a new one.
        if (error instanceof ConnectorError && (error.kind === 'not_found' || error.kind === 'invalid_input'))
          return { expired: true };
        throw error;
      }
      for (const record of data.history ?? []) {
        // A record is taken whole, so the next read can start right after the last one taken.
        if (added.length >= limit) {
          more = true;
          break pages;
        }
        for (const { message } of record.messagesAdded ?? []) {
          const labels = message.labelIds ?? [];
          const folder = labels.includes('INBOX')
            ? 'inbox'
            : spam && labels.includes('SPAM')
              ? 'junk'
              : undefined;
          if (!folder || labels.includes('DRAFT') || taken.has(message.id)) continue;
          taken.add(message.id);
          added.push({ id: message.id, folder });
        }
        next = record.id;
      }
      if (!data.nextPageToken) {
        next = data.historyId ?? next;
        break;
      }
      if (page + 1 >= FEED_PAGES) {
        more = true;
        break;
      }
      pageToken = data.nextPageToken;
    }
    const items = await mapLimit(added, 10, async ({ id, folder }) => {
      try {
        const { data: message } = await client.get<GmailMessage>(`messages/${encodeURIComponent(id)}`, {
          format: 'metadata',
          metadataHeaders: SUMMARY_HEADERS,
        });
        const { from, subject, snippet, date, bulk } = summary(message);
        return { id, folder, from, subject, snippet, ...(date ? { date } : {}), ...(bulk ? { bulk } : {}) };
      } catch (error) {
        // Deleted since it arrived: nothing to act on.
        if (error instanceof ConnectorError && error.kind === 'not_found') return undefined;
        throw error;
      }
    });
    return { items: items.filter((item) => item !== undefined), position: next, more };
  },
};

const MessageId = z.string().trim().min(1).max(100).describe('Message id from gmail_search');

export default defineConnector({
  id: 'gmail',
  name: 'Gmail',
  description:
    'Gmail over the Google API: search with Gmail syntax, read, send, reply, forward, label, archive, drafts.',
  version: '1.0.0',
  homepage: 'https://developers.google.com/workspace/gmail/api',
  instructions:
    'gmail_search takes Gmail search syntax: from:, to:, subject:, is:unread, has:attachment, newer_than:7d, label:, in:anywhere.',
  oauth: { provider: 'google', scopes: ['https://www.googleapis.com/auth/gmail.modify'] },
  personalIdentity: true,
  async test(ctx) {
    const { data } = await api(ctx).get<{ emailAddress: string; messagesTotal?: number }>('profile');
    return { ok: true, identity: data.emailAddress };
  },
  mailFeed: gmailFeed,
  ui: {
    locales: {
      ru: {
        setup: {
          oauth: {
            summary:
              'Вы входите в свой аккаунт Google и разрешаете Manyplug работать с почтой; пароль Manyplug не видит.',
            minutes: 1,
            needs: ['Аккаунт Google с Gmail: личный или рабочий Google Workspace'],
            steps: [
              { text: 'Нажмите **Подключить** и выберите нужный аккаунт Google.' },
              {
                text: 'Google покажет, что Manyplug сможет делать с почтой: читать, разбирать, писать черновики и отправлять. Оставьте все галочки и нажмите **Продолжить**.',
              },
              {
                text: 'Вы вернётесь сюда, и ящик появится под своим адресом. Другие аккаунты Gmail добавляются так же.',
              },
            ],
            tips: [
              'Переименуйте аккаунты (например, «Работа» и «Личное»), чтобы говорить ИИ, какой из них нужен.',
              'Чтобы закрыть доступ, удалите аккаунт здесь или уберите Manyplug в аккаунте Google: **Безопасность → Ваши подключения к сторонним приложениям и сервисам**.',
            ],
            problems: [
              {
                problem: 'Рабочий аккаунт Google Workspace пишет «Доступ заблокирован» или «Access blocked»',
                fix: 'Подключение запретил администратор вашей компании. Попросите его разрешить Manyplug в консоли администратора: **Security → Access and data control → API controls**.',
              },
              {
                problem: 'ИИ пишет, что у него нет доступа к почте',
                fix: 'На странице Google были сняты галочки с разрешений. Нажмите **Переподключить** и оставьте отмеченными все пункты.',
              },
            ],
          },
        },
        prompts: [
          'Что пришло от Анны на этой неделе, на что я ещё не ответил?',
          'Найди последний счёт от ACME в рабочей почте и коротко перескажи.',
          'Набросай вежливый ответ на последнее письмо арендодателя. Не отправляй.',
          'Перенеси вчерашние рассылки в личной почте в архив.',
        ],
        description:
          'Gmail через Google API: поиск с синтаксисом Gmail, чтение, отправка, ответы, пересылка, ярлыки, архив и черновики.',
        actions: {
          search: {
            title: 'Поиск писем',
            description:
              'Находит письма, сначала новые: отправитель, тема, начало текста. По умолчанию — во входящих.',
          },
          read: {
            title: 'Чтение письма',
            description:
              'Открывает письмо как обычный текст, без цитат прошлой переписки, со списком вложений.',
          },
          send: { title: 'Отправка письма', description: 'Отправляет новое письмо. Текст — без оформления.' },
          reply: {
            title: 'Ответ на письмо',
            description: 'Отвечает в той же цепочке писем. Можно ответить всем получателям.',
          },
          forward: {
            title: 'Пересылка письма',
            description: 'Пересылает письмо со всеми вложениями и, если нужно, с вашим комментарием.',
          },
          create_draft: {
            title: 'Черновик',
            description:
              'Сохраняет черновик, в том числе ответ в цепочке, чтобы вы проверили и отправили его сами.',
          },
          modify: {
            title: 'Ярлыки, архив и отметки',
            description:
              'Отмечает письма прочитанными или непрочитанными, ставит звёздочку, убирает в архив, добавляет и снимает ярлыки.',
          },
          trash: {
            title: 'Удаление в корзину',
            description:
              'Переносит письма в корзину. Gmail удалит их через 30 дней, а до этого их можно вернуть.',
          },
          list_labels: {
            title: 'Список ярлыков',
            description: 'Системные и ваши ярлыки Gmail, у ваших — число непрочитанных.',
          },
        },
      },
      en: {
        setup: {
          oauth: {
            summary:
              'You sign in to your Google account and allow Manyplug to work with your mail; Manyplug never sees your password.',
            minutes: 1,
            needs: ['A Google account with Gmail: personal or a Google Workspace work account'],
            steps: [
              { text: 'Click **Connect** and choose the Google account you want to add.' },
              {
                text: 'Google lists what Manyplug may do with your mail: read, organise, draft and send. Leave every box ticked and click **Continue**.',
              },
              {
                text: 'You are back here and the mailbox shows up under its address. Add more Gmail accounts the same way.',
              },
            ],
            tips: [
              'Rename accounts (for example Work and Personal) so you can tell the AI which one to use.',
              'To cut access, delete the account here or remove Manyplug in your Google Account under **Security → Your connections to third-party apps & services**.',
            ],
            problems: [
              {
                problem: 'A Google Workspace work account says “Access blocked”',
                fix: 'Your company admin has not allowed the app. Ask them to allow Manyplug in the Admin console under **Security → Access and data control → API controls**.',
              },
              {
                problem: 'The AI says it has no access to your mail',
                fix: 'Some permission boxes were unticked on the Google page. Click **Reconnect** and leave every box ticked.',
              },
            ],
          },
        },
        prompts: [
          'What came in from Anna this week that I have not answered yet?',
          'Find the latest invoice from ACME in my work mail and summarise it.',
          'Draft a polite reply to the last email from my landlord. Do not send it.',
          'Archive yesterday’s newsletters in my personal inbox.',
        ],
        actions: {
          search: {
            title: 'Search mail',
            description:
              'Finds messages, newest first, with sender, subject and a snippet. Inbox by default.',
          },
          read: {
            title: 'Read a message',
            description: 'Opens a message as plain text without the quoted history, with its attachments.',
          },
          send: { title: 'Send an email', description: 'Sends a new plain-text email.' },
          reply: { title: 'Reply', description: 'Replies in the same thread, optionally to all recipients.' },
          forward: {
            title: 'Forward',
            description: 'Forwards a message with all its attachments and an optional note.',
          },
          create_draft: {
            title: 'Create a draft',
            description: 'Saves a draft, a reply in a thread too, for you to review and send yourself.',
          },
          modify: {
            title: 'Labels, archive and marks',
            description: 'Marks messages read or unread, stars them, archives them, adds or removes labels.',
          },
          trash: {
            title: 'Move to trash',
            description:
              'Moves messages to Trash. Gmail deletes them after 30 days; until then they can be restored.',
          },
          list_labels: {
            title: 'List labels',
            description: 'System and your own Gmail labels, with unread counts for yours.',
          },
        },
      },
    },
  },
  actions: (action) => [
    action({
      name: 'search',
      keywords: 'find emails inbox unread new letters messages sender subject check mail who wrote',
      title: 'Search mail',
      description: 'Finds messages, newest first, with sender, subject and snippet. Default: inbox.',
      input: z.object({
        query: z
          .string()
          .trim()
          .max(1000)
          .default('in:inbox')
          .describe('Gmail search, e.g. "from:bank is:unread"'),
        limit: z.number().int().min(1).max(50).default(MAIL_PAGE),
        cursor: z.string().max(200).optional().describe('nextCursor from the previous page'),
      }),
      hints: { readOnly: true, idempotent: true },
      capability: mailSearch((input) => ({
        query: [
          input.query,
          input.from && `from:${quoted(input.from)}`,
          input.to && `to:${quoted(input.to)}`,
          input.since && `after:${Math.floor(Date.parse(input.since) / 1000)}`,
          input.until && `before:${Math.ceil(Date.parse(input.until) / 1000)}`,
          input.unread_only && 'is:unread',
          input.folder && `in:${quoted(GMAIL_FOLDERS[input.folder.toLowerCase()] ?? input.folder)}`,
        ]
          .filter(Boolean)
          .join(' '),
        limit: input.limit,
      })),
      run: async ({ query, limit, cursor }, ctx) => {
        const client = api(ctx);
        const { data } = await client.get<{
          messages?: { id: string }[];
          nextPageToken?: string;
          resultSizeEstimate?: number;
        }>('messages', { q: query, maxResults: limit, ...(cursor ? { pageToken: cursor } : {}) });
        const ids = (data.messages ?? []).map((m) => m.id);
        const messages = await mapLimit(ids, 10, async (id) => {
          const { data: message } = await client.get<GmailMessage>(`messages/${id}`, {
            format: 'metadata',
            metadataHeaders: SUMMARY_HEADERS,
          });
          return summary(message, ctx.account.identity);
        });
        return {
          ...(data.resultSizeEstimate !== undefined ? { estimatedTotal: data.resultSizeEstimate } : {}),
          messages,
          ...(data.nextPageToken ? { nextCursor: data.nextPageToken } : {}),
        };
      },
    }),
    action({
      name: 'read',
      keywords: 'open email full text body attachments download attachment',
      title: 'Read message',
      description:
        'Returns a message as plain text (quoted history removed by default) with the attachment list.',
      input: z.object({ id: MessageId, ...ReadOptions }),
      hints: { readOnly: true, idempotent: true },
      capability: mailRead,
      run: async ({ id, maxChars, includeQuoted }, ctx) => {
        const { message, content } = await getContent(ctx, id);
        const labels = message.labelIds ?? [];
        return readResult(content, {
          id,
          maxChars,
          includeQuoted,
          unread: labels.includes('UNREAD'),
          extra: { threadId: message.threadId, labels },
        });
      },
    }),
    action({
      name: 'send',
      keywords: 'write compose new email',
      title: 'Send email',
      description: 'Sends a new email. The body is plain text.',
      input: z.object({
        to: Addresses.min(1),
        cc: Addresses.optional(),
        bcc: Addresses.optional(),
        subject: z.string().trim().max(998).default('').describe('Default for replies: Re: original subject'),
        body: z.string().max(200_000),
        replyToId: MessageId.optional().describe('Send as a reply in the thread of this message'),
      }),
      hints: { readOnly: false, destructive: false },
      // Reaches other people and cannot be taken back: asks first under the default rules.
      risk: 'dangerous',
      capability: mailSend,
      run: async ({ to, cc, bcc, subject, body, replyToId }, ctx) => {
        if (!replyToId) return sendMessage(ctx, { to, cc, bcc, subject, text: body });
        const { message, content } = await getContent(ctx, replyToId);
        const threading = threadingHeaders(content);
        const mail = { ...threading, to, cc, bcc, ...(subject ? { subject } : {}), text: body };
        return sendMessage(ctx, mail, message.threadId);
      },
    }),
    action({
      name: 'reply',
      keywords: 'answer respond email',
      title: 'Reply',
      description: 'Replies in the same thread. replyAll also copies the other recipients.',
      input: z.object({
        id: MessageId,
        body: z.string().max(200_000).describe('Plain-text reply, without the quoted original'),
        replyAll: z.boolean().default(false),
        cc: Addresses.optional(),
      }),
      hints: { readOnly: false, destructive: false },
      // Reaches other people and cannot be taken back: asks first under the default rules.
      risk: 'dangerous',
      run: async ({ id, body, replyAll, cc }, ctx) => {
        const [{ message, content }, me] = await Promise.all([getContent(ctx, id), profileEmail(ctx)]);
        const reply = buildReply(content, { me, body, replyAll, cc });
        const result = await sendMessage(ctx, reply, message.threadId);
        return { ...result, to: reply.to, ...(reply.cc ? { cc: reply.cc } : {}) };
      },
    }),
    action({
      name: 'forward',
      keywords: 'share pass on email',
      title: 'Forward',
      description: 'Forwards a message with all attachments (as the original email) and an optional note.',
      input: z.object({ id: MessageId, to: Addresses.min(1), body: z.string().max(200_000).default('') }),
      hints: { readOnly: false, destructive: false },
      // Reaches other people and cannot be taken back: asks first under the default rules.
      risk: 'dangerous',
      run: async ({ id, to, body }, ctx) => {
        const { raw } = await getRaw(ctx, id);
        // The subject comes from the header block alone: parsing the body would decode every attachment.
        const end = raw.indexOf('\r\n\r\n');
        const { subject } = await parseRaw(end > 0 ? raw.subarray(0, end + 4) : raw);
        return sendMessage(ctx, buildForward(raw, subject, { to, body }));
      },
    }),
    action({
      name: 'create_draft',
      keywords: 'draft compose prepare email',
      title: 'Create draft',
      description: 'Saves a draft (optionally a reply in a thread) for the user to review and send.',
      input: z.object({
        to: Addresses.default([]),
        cc: Addresses.optional(),
        subject: z.string().trim().max(998).default(''),
        body: z.string().max(200_000),
        replyToId: MessageId.optional().describe('Make the draft a reply to this message'),
      }),
      hints: { readOnly: false, destructive: false },
      risk: 'write',
      run: async ({ to, cc, subject, body, replyToId }, ctx) => {
        let mail: Mail.Options = { to, cc, subject, text: body };
        let threadId: string | undefined;
        if (replyToId) {
          const [{ message, content }, me] = await Promise.all([
            getContent(ctx, replyToId),
            profileEmail(ctx),
          ]);
          const reply = buildReply(content, { me, body, replyAll: false, cc });
          mail = { ...reply, ...(to.length ? { to } : {}) };
          threadId = message.threadId;
        }
        const raw = await composeMessage(mail);
        const { data } = await api(ctx).post<{ id: string; message: { id: string } }>('drafts', {
          message: { raw: raw.toString('base64url'), ...(threadId ? { threadId } : {}) },
        });
        return { draftId: data.id, messageId: data.message.id };
      },
    }),
    action({
      name: 'modify',
      keywords: 'archive mark read unread star label newsletters cleanup',
      title: 'Label / archive / mark',
      description:
        'Changes messages: mark read/unread, star, archive (remove from inbox), add or remove labels by name.',
      input: z.object({
        ids: z.array(MessageId).min(1).max(500),
        read: z.boolean().optional(),
        starred: z.boolean().optional(),
        archive: z.boolean().optional().describe('true removes from inbox, false moves back to inbox'),
        addLabels: z.array(z.string().max(200)).max(20).default([]),
        removeLabels: z.array(z.string().max(200)).max(20).default([]),
      }),
      hints: { readOnly: false, destructive: false, idempotent: true },
      risk: 'write',
      run: async ({ ids, read, starred, archive, addLabels, removeLabels }, ctx) => {
        const add = await labelIds(ctx, addLabels);
        const remove = await labelIds(ctx, removeLabels);
        if (read === true) remove.push('UNREAD');
        if (read === false) add.push('UNREAD');
        if (starred === true) add.push('STARRED');
        if (starred === false) remove.push('STARRED');
        if (archive === true) remove.push('INBOX');
        if (archive === false) add.push('INBOX');
        if (!add.length && !remove.length) throw new ConnectorError('invalid_input', 'Nothing to change.');
        await api(ctx).post('messages/batchModify', { ids, addLabelIds: add, removeLabelIds: remove });
        return { updated: ids.length };
      },
    }),
    action({
      name: 'trash',
      keywords: 'delete remove spam emails bin',
      title: 'Move to trash',
      description: 'Moves messages to Trash (Gmail deletes them after 30 days; restore with untrash).',
      input: z.object({ ids: z.array(MessageId).min(1).max(100), untrash: z.boolean().default(false) }),
      hints: { readOnly: false, destructive: true, idempotent: true },
      // Restorable for 30 days with untrash.
      risk: 'write',
      undo: { kind: 'action', action: 'trash', note: 'Call again with untrash: true' },
      run: async ({ ids, untrash }, ctx) => {
        const client = api(ctx);
        await mapLimit(ids, 5, (id) => client.post(`messages/${id}/${untrash ? 'untrash' : 'trash'}`));
        return { [untrash ? 'restored' : 'trashed']: ids.length };
      },
    }),
    action({
      name: 'list_labels',
      keywords: 'folders labels categories',
      title: 'List labels',
      description: 'Lists Gmail labels (system and user) with unread counts for user labels.',
      input: z.object({}),
      hints: { readOnly: true, idempotent: true },
      run: async (_input, ctx) => ({
        labels: (await labels(ctx, true)).map((l) => ({
          name: l.name,
          ...(l.type === 'system' ? { system: true } : {}),
        })),
      }),
    }),
  ],
});

const profileCache = new Map<string, string>();

/** The mailbox address, needed to leave yourself out of reply recipients. */
async function profileEmail(ctx: Ctx): Promise<string> {
  const cached = profileCache.get(ctx.account.id) ?? ctx.account.identity;
  if (cached) return cached;
  const { data } = await api(ctx).get<{ emailAddress: string }>('profile');
  profileCache.set(ctx.account.id, data.emailAddress);
  return data.emailAddress;
}
