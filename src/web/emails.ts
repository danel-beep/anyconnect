import { BRAND } from '../brand.js';
import type { MailMessage } from '../mail/mailer.js';
import { type Key, type Locale, type Translate, translator } from './i18n.js';

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** One of the hub's emails: a greeting, a few short paragraphs and one button. */
export interface EmailContent {
  tag: string;
  subject: Key;
  paragraphs: Key[];
  /** Paragraphs that need the recipient's translator to be written (lists of findings), after `paragraphs`. */
  body?: (t: Translate) => string[];
  cta: { label: Key; url: string };
  vars: Record<string, string | number>;
  /** Dates written in the recipient's language (`{name}` in the texts). */
  dates?: Record<string, Date>;
  /** A plan id whose localized name fills `{plan}`. */
  plan?: string;
  /** The small print, when the default ("you have an account, manage your plan") does not fit. */
  footer?: Key;
}

export interface ComposeOptions {
  /** `{url}` of the default footer. */
  billingUrl: string;
  /**
   * For mail the person can turn off (`optionalEmailOf`): their one-click unsubscribe link. It goes
   * in the footer and in `List-Unsubscribe` / `List-Unsubscribe-Post` (RFC 8058), which mail apps
   * show as an "Unsubscribe" button.
   */
  unsubscribeUrl?: string | undefined;
  /** Same key = same email, sent once by the provider (see `MailMessage.idempotencyKey`). */
  idempotencyKey?: string | undefined;
}

/** Light colours inline (every client), dark ones from the stylesheet where a client supports it. */
const C = {
  page: '#f4f4f5',
  card: '#ffffff',
  text: '#18181b',
  muted: '#71717a',
  accent: '#f97316',
  accentText: '#ffffff',
};

const STYLE = [
  // Long words and links (a pasted URL in a trigger's preview) wrap instead of widening the phone screen.
  'p{overflow-wrap:anywhere;word-break:break-word}',
  '@media (max-width:480px){.mp-page{padding:12px!important}.mp-card{padding:20px!important}}',
  '@media (prefers-color-scheme:dark){',
  '.mp-page{background:#18181b!important}',
  '.mp-card{background:#27272a!important}',
  '.mp-text{color:#f4f4f5!important}',
  '.mp-muted,.mp-muted a{color:#a1a1aa!important}',
  '}',
].join('');

/**
 * Renders an email in the recipient's language as plain text and simple inline-styled HTML (mail
 * clients drop most stylesheets: the `<style>` only adds dark colours and the phone layout where it
 * is read). Every value is escaped; links are only the hub's own URLs.
 */
export function composeEmail(
  to: { email: string; name: string | null; locale: Locale },
  content: EmailContent,
  opts: ComposeOptions,
): MailMessage {
  const t = translator(to.locale);
  const vars: Record<string, string | number> = { brand: BRAND.name, ...content.vars };
  for (const [key, date] of Object.entries(content.dates ?? {})) {
    // The hub does not know the reader's zone: say the moment with its time and "UTC", so a plan
    // that ends at 03:00 UTC is not read as the whole day in New York or Kolkata.
    vars[key] = date.toLocaleString(to.locale === 'ru' ? 'ru-RU' : 'en-US', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'UTC',
      timeZoneName: 'short',
    });
  }
  if (content.plan) vars.plan = t(`plan.${content.plan}.name` as Key);
  const name = to.name?.trim().split(/\s+/)[0];
  const hello = name ? t('email.helloName', { name }) : t('email.hello');
  const paragraphs = [...content.paragraphs.map((key) => t(key, vars)), ...(content.body?.(t) ?? [])];
  const cta = t(content.cta.label, vars);
  const signoff = t('email.signoff', vars);
  const footer = t(content.footer ?? 'email.footer', { ...vars, url: opts.billingUrl });
  const unsubscribe = opts.unsubscribeUrl;
  const subject = t(content.subject, vars);

  const text = [
    hello,
    ...paragraphs,
    `${cta}: ${content.cta.url}`,
    signoff,
    `-- \n${footer}${unsubscribe ? `\n${t('email.unsubscribe', { url: unsubscribe })}` : ''}`,
  ].join('\n\n');

  const p = (s: string) =>
    `<p class="mp-text" style="margin:0 0 16px;line-height:1.5;color:${C.text}">${esc(s)}</p>`;
  const small = (inner: string, margin = '0') =>
    `<p class="mp-muted" style="margin:${margin};font-size:12px;line-height:1.5;color:${C.muted}">${inner}</p>`;
  const html = [
    '<!doctype html>',
    `<html lang="${to.locale}" dir="ltr"><head>`,
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="supported-color-schemes" content="light dark">',
    `<title>${esc(subject)}</title>`,
    `<style>${STYLE}</style>`,
    '</head>',
    `<body class="mp-page" style="margin:0;padding:24px;background:${C.page};font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:${C.text}">`,
    // The inbox preview line: the first paragraph, not "Manyplug Hi Ann".
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(paragraphs[0] ?? subject)}</div>`,
    `<div class="mp-card" style="max-width:520px;margin:0 auto;background:${C.card};border-radius:12px;padding:28px">`,
    `<p style="margin:0 0 20px;font-weight:700;font-size:18px;color:${C.accent}">${esc(BRAND.name)}</p>`,
    p(hello),
    ...paragraphs.map(p),
    `<p style="margin:24px 0 8px"><a href="${esc(content.cta.url)}" style="display:inline-block;background:${C.accent};color:${C.accentText};text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600">${esc(cta)}</a></p>`,
    small(
      `${esc(t('email.linkFallback'))}<br><a href="${esc(content.cta.url)}" style="color:${C.muted};word-break:break-all">${esc(content.cta.url)}</a>`,
      '0 0 24px',
    ),
    p(signoff),
    small(esc(footer), '24px 0 0'),
    unsubscribe
      ? small(
          `<a href="${esc(unsubscribe)}" style="color:${C.muted}">${esc(t('email.unsubscribeLink'))}</a>`,
          '8px 0 0',
        )
      : '',
    '</div></body></html>',
  ].join('');

  return {
    to: to.email,
    subject,
    text,
    html,
    tag: content.tag,
    headers: {
      // An automatic message (RFC 3834): out-of-office and other auto-replies stay quiet.
      'Auto-Submitted': 'auto-generated',
      'X-Auto-Response-Suppress': 'OOF, AutoReply',
      ...(unsubscribe
        ? { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
        : {}),
    },
    ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
  };
}
