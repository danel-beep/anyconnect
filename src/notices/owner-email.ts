import { eq } from 'drizzle-orm';
import type { NoticeDelivery, OwnerNotice, OwnerNotifier } from '../core/owner-notices.js';
import { localeColumns } from '../core/user-locale.js';
import type { Db } from '../db/client.js';
import { users } from '../db/schema.js';
import { resolveLocale } from '../lib/locale.js';
import type { Logger } from '../logger.js';
import type { Mailer } from '../mail/mailer.js';
import { composeEmail, type EmailContent } from '../web/emails.js';
import type { Key, Locale } from '../web/i18n.js';
import { type EmailPreferences, optionalEmailOf } from './email-preferences.js';
import { opsAlertLines, opsAlertTitle } from './ops-alert-text.js';

/**
 * Owner notices by email, for owners who have not linked Telegram (see `FallbackOwnerNotifier`).
 * Without a mailer (`MAIL_PROVIDER=none`) there is no channel. Third-party text (previews) goes in
 * as values, which `composeEmail` escapes. Optional mail (trigger reports) is not sent to owners who
 * turned it off and carries their unsubscribe link.
 */
export class EmailOwnerNotifier implements OwnerNotifier {
  constructor(
    private readonly deps: {
      db: Db;
      mailer: Mailer | undefined;
      publicUrl: string;
      logger: Logger;
      preferences: EmailPreferences;
    },
  ) {}

  async reachable(userId: string): Promise<boolean> {
    if (!this.deps.mailer) return false;
    const [user] = await this.deps.db
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return user?.status === 'active';
  }

  async notify(userId: string, notice: OwnerNotice): Promise<NoticeDelivery> {
    const { mailer, db, logger } = this.deps;
    if (!mailer) return 'no_channel';
    const content = emailOf(notice, this.deps.publicUrl);
    if (!content) return 'no_channel';
    const [user] = await db
      .select({
        email: users.email,
        name: users.name,
        ...localeColumns,
        status: users.status,
        optOut: users.emailOptOut,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user || user.status !== 'active') return 'no_channel';
    const group = optionalEmailOf(content.tag);
    if (group && user.optOut.includes(group)) return 'no_channel';
    const locale = resolveLocale(user);
    try {
      await mailer.send(
        composeEmail({ email: user.email, name: user.name, locale }, content, {
          billingUrl: `${this.deps.publicUrl}/app/billing`,
          unsubscribeUrl: group ? await this.deps.preferences.unsubscribeUrl(userId, group) : undefined,
        }),
      );
      return 'sent';
    } catch (error) {
      logger.warn({ err: error, notice: notice.kind }, 'owner notice email not delivered');
      return 'failed';
    }
  }
}

/** The email for a notice. `publicUrl` builds links to the hub's own pages. */
export function emailOf(notice: OwnerNotice, publicUrl = ''): EmailContent | undefined {
  switch (notice.kind) {
    case 'confirmation_waiting':
      return {
        tag: 'notice.confirmation_waiting',
        footer: 'email.footer.triggers',
        subject: 'email.confirm.subject',
        paragraphs: ['email.confirm.body', 'email.confirm.expires', 'email.notice.telegramTip'],
        cta: { label: 'email.confirm.cta', url: notice.url },
        vars: {
          action: notice.action,
          service: notice.service,
          account: notice.account,
          minutes: notice.expiresMinutes,
        },
      };
    case 'trigger_fired': {
      const paragraphs: Key[] = ['email.trigger.what'];
      if (notice.title) paragraphs.push('email.trigger.titleLine');
      if (notice.preview) paragraphs.push('email.trigger.preview');
      if (notice.summary) paragraphs.push('email.trigger.ai');
      paragraphs.push('email.notice.telegramTip');
      return {
        tag: 'notice.trigger_fired',
        footer: 'email.footer.triggers',
        subject: 'email.trigger.subject',
        paragraphs,
        cta: { label: 'email.trigger.cta', url: notice.url },
        vars: {
          trigger: notice.trigger,
          service: notice.service,
          account: notice.account,
          from: notice.from ?? '—',
          title: notice.title ?? '',
          preview: notice.preview,
          summary: notice.summary ?? '',
        },
      };
    }
    case 'ai_key_rejected':
      return {
        tag: 'notice.ai_key_rejected',
        footer: 'email.footer.triggers',
        subject: 'email.aiKeyRejected.subject',
        paragraphs: ['email.aiKeyRejected.reason', 'email.aiKeyRejected.body'],
        cta: { label: 'email.aiKeyRejected.cta', url: notice.url },
        vars: { provider: notice.provider, key: notice.key, trigger: notice.trigger, reason: notice.reason },
      };
    case 'trigger_paused':
      return {
        tag: 'notice.trigger_paused',
        footer: 'email.footer.triggers',
        subject: notice.reason === 'limit' ? 'email.paused.subject' : 'email.aiLimit.subject',
        paragraphs: ['email.paused.body'],
        cta: { label: 'email.paused.cta', url: notice.url },
        vars: { trigger: notice.trigger, n: notice.limit },
      };
    case 'security':
      return {
        tag: `notice.security.${notice.event}`,
        footer: 'email.footer.account',
        subject: `notice.security.${notice.event}.title`,
        paragraphs: [
          ...(notice.subject ? (['notice.security.subject'] as const) : []),
          `notice.security.${notice.event}.fix`,
        ],
        cta: { label: `notice.security.${notice.event}.cta`, url: notice.url },
        vars: { subject: notice.subject },
      };
    case 'ops_alert':
      return {
        tag: 'notice.ops_alert',
        subject: opsAlertTitle(notice),
        paragraphs: [],
        body: (t) => opsAlertLines(t, notice),
        cta: { label: 'notice.ops.open', url: notice.url },
        vars: {},
        footer: 'notice.ops.footer',
      };
    case 'accounts_need_reauth': {
      const [only] = notice.accounts;
      return {
        tag: 'notice.accounts_need_reauth',
        subject: 'notice.reauth.title',
        paragraphs: [],
        // One line per account (service · name (its own words)), then why.
        body: (t) => [
          ...notice.accounts.map((a) => `${a.service} · ${a.account}${a.reason ? ` (${a.reason})` : ''}`),
          t('notice.reauth.why', { n: notice.accounts.length }),
        ],
        footer: 'email.footer.account',
        // One account: straight to its sign-in. Several: the services page lists each with its button.
        cta: {
          label: 'notice.reauth.action',
          url: notice.accounts.length === 1 && only ? only.url : `${publicUrl}/app/services`,
        },
        vars: { n: notice.accounts.length },
      };
    }
  }
}

/** Tries each channel in order and stops at the first that delivers (Telegram, then email). */
export class FallbackOwnerNotifier implements OwnerNotifier {
  constructor(private readonly channels: OwnerNotifier[]) {}

  async reachable(userId: string): Promise<boolean> {
    for (const channel of this.channels) if (await channel.reachable(userId)) return true;
    return false;
  }

  async notify(userId: string, notice: OwnerNotice): Promise<NoticeDelivery> {
    let result: NoticeDelivery = 'no_channel';
    for (const channel of this.channels) {
      const delivery = await channel.notify(userId, notice);
      if (delivery === 'sent') return 'sent';
      if (delivery === 'failed') result = 'failed';
    }
    return result;
  }
}
