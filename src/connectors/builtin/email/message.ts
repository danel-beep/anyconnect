import { type AddressObject, type EmailAddress, type ParsedMail, simpleParser } from 'mailparser';
import addressparser from 'nodemailer/lib/addressparser/index.js';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import type Mail from 'nodemailer/lib/mailer/index.js';
import { z } from 'zod';
import { ConnectorError } from '../../sdk.js';

/**
 * Email helpers shared by every mail connector (IMAP/SMTP, Gmail, ...): parsing raw RFC 5322
 * messages into compact results for the AI, building replies and forwards, composing messages.
 */

export const Addresses = z
  .array(z.string().trim().min(3).max(320))
  .max(50)
  .describe('Addresses: "a@b.com" or "Name <a@b.com>"');

/** Shared inputs of the "read" action of mail connectors. */
export const ReadOptions = {
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(100_000)
    .default(6000)
    .describe('Cut the body after this many characters'),
  includeQuoted: z.boolean().default(false).describe('Keep the quoted previous messages at the end'),
};

export const formatAddress = (a: { name?: string | undefined; address?: string | undefined }): string =>
  a.name && a.address ? `${displayName(a.name)} <${a.address}>` : (a.address ?? a.name ?? '');

/** Names made only of letters, digits, spaces and `.'_-` read the same without quotes. */
const PLAIN_NAME = /^[\p{L}\p{M}\p{N} .'_-]*$/u;

/**
 * A display name as it goes into an address string. The sender chooses it, and unquoted it is
 * parsed as part of the address list: `"Ann <evil@x.example>" <ann@y.example>` printed as
 * `Ann <evil@x.example> <ann@y.example>` reads back as evil@x.example, so a reply (or an AI that
 * copies the address) would go to someone the person never wrote to. Anything beyond plain words is
 * quoted, with quotes and backslashes escaped and line breaks turned into spaces.
 */
function displayName(name: string): string {
  const oneLine = name.replace(/\p{Cc}+/gu, ' ');
  return PLAIN_NAME.test(oneLine) ? oneLine : `"${oneLine.replace(/[\\"]/g, '\\$&')}"`;
}

export const isoDate = (value: Date | string | number | undefined): string | undefined => {
  if (value === undefined || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().replace(/\.\d{3}Z$/, 'Z');
};

/**
 * What reading and replying need of a message: headers, plain text and the attachment list. A
 * parsed raw message (`parseRaw`) is one; a service that describes messages part by part (Gmail's
 * full format) builds one without downloading attachment bytes (see `addressObject`).
 */
export interface MailContent {
  from?: AddressObject | undefined;
  to?: AddressObject | AddressObject[] | undefined;
  cc?: AddressObject | AddressObject[] | undefined;
  replyTo?: AddressObject | undefined;
  subject?: string | undefined;
  date?: Date | undefined;
  messageId?: string | undefined;
  references?: string | string[] | undefined;
  text?: string | undefined;
  attachments: ReadonlyArray<{ filename?: string | undefined; contentType: string; size: number }>;
}

/** A header value with addresses ("Ann <a@x>, b@y") as mailparser gives it. */
export function addressObject(value: string | undefined): AddressObject | undefined {
  if (!value?.trim()) return undefined;
  const list = addressparser(value, { flatten: true }).flatMap((a) =>
    'address' in a && a.address ? [{ address: a.address, name: a.name ?? '' }] : [],
  );
  return list.length ? { value: list, text: value, html: '' } : undefined;
}

/**
 * Parses a raw message. Anyone can send a message, so a structure mailparser refuses (it stops at
 * thousands of nested parts) is this message's problem, not the mail service's or the hub's: it is
 * reported as such, and does not count against the account's health.
 */
export async function parseRaw(raw: Buffer | string): Promise<ParsedMail> {
  try {
    return await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  } catch (error) {
    throw new ConnectorError(
      'invalid_input',
      `This message cannot be read: its structure is broken (${error instanceof Error ? error.message : 'unknown error'}).`,
      { cause: error },
    );
  }
}

const addressList = (value: AddressObject | AddressObject[] | undefined): EmailAddress[] =>
  (Array.isArray(value) ? value : value ? [value] : [])
    .flatMap((group) => group.value)
    .filter((a) => a.address);

/** Removes the quoted history at the end of a reply ("> ..." lines and the "On ... wrote:" line). */
export function stripQuotedTail(text: string): { text: string; removed: boolean } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === '') end--;
  let cut = end;
  while (cut > 0 && (lines[cut - 1]!.trimStart().startsWith('>') || lines[cut - 1]!.trim() === '')) cut--;
  if (cut === end) return { text, removed: false };
  const intro = lines[cut - 1];
  if (intro && /(wrote|написал[аи]?|пишет|schrieb|a écrit|escribió):?\s*$/i.test(intro.trim())) cut--;
  if (cut <= 0) return { text, removed: false };
  return { text: lines.slice(0, cut).join('\n').trimEnd(), removed: true };
}

/** The result of a "read" action: headers, plain-text body (cut), attachment list. */
export function readResult(
  parsed: MailContent,
  options: {
    id: string;
    maxChars: number;
    includeQuoted: boolean;
    unread?: boolean;
    extra?: Record<string, unknown>;
  },
): Record<string, unknown> {
  let text = (parsed.text ?? '').trim();
  let quotedRemoved = false;
  if (!options.includeQuoted) ({ text, removed: quotedRemoved } = stripQuotedTail(text));
  const totalChars = text.length;
  const truncated = totalChars > options.maxChars;
  if (truncated) text = `${text.slice(0, options.maxChars)}…`;
  const from = addressList(parsed.from).map(formatAddress);
  const to = addressList(parsed.to).map(formatAddress);
  const cc = addressList(parsed.cc).map(formatAddress);
  const replyTo = addressList(parsed.replyTo).map(formatAddress);
  const date = isoDate(parsed.date);
  return {
    id: options.id,
    ...options.extra,
    ...(date ? { date } : {}),
    from: from[0] ?? '',
    ...(to.length ? { to } : {}),
    ...(cc.length ? { cc } : {}),
    ...(replyTo.length && replyTo[0] !== from[0] ? { replyTo } : {}),
    subject: parsed.subject ?? '(no subject)',
    ...(options.unread ? { unread: true } : {}),
    text,
    ...(truncated ? { truncated: true, totalChars } : {}),
    ...(quotedRemoved ? { quotedHistoryRemoved: true } : {}),
    ...(parsed.attachments.length
      ? {
          attachments: parsed.attachments.map((a) => ({
            filename: a.filename ?? 'attachment',
            contentType: a.contentType,
            size: a.size,
          })),
        }
      : {}),
  };
}

export const reSubject = (prefix: 'Re' | 'Fwd', subject: string | undefined) => {
  const s = subject?.trim() || '';
  return new RegExp(`^${prefix}:`, 'i').test(s) ? s : `${prefix}: ${s}`.trim();
};

const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

/** Headers that put a new message into the thread of `original`: Re: subject, In-Reply-To, References. */
export function threadingHeaders(
  original: MailContent,
): Pick<Mail.Options, 'inReplyTo' | 'references'> & { subject: string } {
  const previous = Array.isArray(original.references)
    ? original.references
    : original.references
      ? [original.references]
      : [];
  const references = [...previous, ...(original.messageId ? [original.messageId] : [])];
  return {
    subject: reSubject('Re', original.subject),
    ...(original.messageId ? { inReplyTo: original.messageId } : {}),
    ...(references.length ? { references } : {}),
  };
}

/**
 * Builds a reply to `original` sent from `me`: recipients (Reply-To, else From; with replyAll the
 * other recipients in copy, never yourself), Re: subject and threading headers.
 */
export function buildReply(
  original: MailContent,
  options: { me: string; body: string; replyAll: boolean; cc?: string[] | undefined },
): Mail.Options & { to: string[]; cc?: string[] } {
  const { me } = options;
  const primary = addressList(original.replyTo).length
    ? addressList(original.replyTo)
    : addressList(original.from);
  const to = primary.filter((a) => !same(a.address, me)).map(formatAddress);
  const others = options.replyAll
    ? [...addressList(original.to), ...addressList(original.cc)]
        .filter((a) => !same(a.address, me) && !primary.some((x) => same(x.address, a.address!)))
        .map(formatAddress)
    : [];
  // Replying to your own message answers its original recipients.
  if (!to.length)
    to.push(
      ...addressList(original.to)
        .filter((a) => !same(a.address, me))
        .map(formatAddress),
    );
  if (!to.length) throw new ConnectorError('invalid_input', 'The message has no one to reply to.');
  const cc = [...others, ...(options.cc ?? [])];
  return { to, ...(cc.length ? { cc } : {}), text: options.body, ...threadingHeaders(original) };
}

/** A forward that carries the original message (with all its attachments) as an .eml attachment. */
export function buildForward(
  raw: Buffer,
  subject: string | undefined,
  options: { to: string[]; body: string },
): Mail.Options {
  return {
    to: options.to,
    subject: reSubject('Fwd', subject),
    text: options.body,
    attachments: [
      {
        filename: `${(subject || 'message').replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 80)}.eml`,
        content: raw,
        contentType: 'message/rfc822',
        contentDisposition: 'attachment',
      },
    ],
  };
}

/** Builds the raw RFC 5322 message once, so the very same bytes are sent and saved. */
export function composeMessage(mail: Mail.Options): Promise<Buffer> {
  return new MailComposer(mail).compile().build();
}

/** Bare addresses of all recipients (To, Cc, Bcc) for the SMTP envelope. */
export function envelopeRecipients(mail: Mail.Options): string[] {
  return [mail.to, mail.cc, mail.bcc]
    .flatMap((list) => (Array.isArray(list) ? list : list ? [list] : []))
    .flatMap((a) => (typeof a === 'string' ? addressparser(a, { flatten: true }) : [a]))
    .flatMap((a) => ('address' in a && a.address ? [a.address] : []));
}
