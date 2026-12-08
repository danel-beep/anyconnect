import { BRAND } from '../brand.js';
import type { NoticeDelivery, OwnerNotice, OwnerNotifier } from '../core/owner-notices.js';
import type { Logger } from '../logger.js';
import { opsAlertLines, opsAlertTitle } from '../notices/ops-alert-text.js';
import type { Locale, Translate } from '../web/i18n.js';
import { pickLocale } from './confirmations.js';
import type { NotificationChannels } from './notifications.js';
import { escapeHtml, type TelegramBot } from './telegram.js';

/** Owner notices through the hub's Telegram bot, in the owner's language. */
export class TelegramOwnerNotifier implements OwnerNotifier {
  constructor(
    private readonly deps: {
      channels: NotificationChannels;
      bot: TelegramBot | undefined;
      t: (locale: Locale) => Translate;
      logger: Logger;
    },
  ) {}

  async reachable(userId: string): Promise<boolean> {
    return Boolean(this.deps.bot && (await this.deps.channels.telegram(userId)));
  }

  async notify(userId: string, notice: OwnerNotice): Promise<NoticeDelivery> {
    const { bot, channels, logger } = this.deps;
    if (!bot) return 'no_channel';
    const target = await channels.telegram(userId);
    if (!target) return 'no_channel';
    try {
      await bot.sendMessage(target.chat, renderNotice(this.deps.t(pickLocale(target.locale)), notice));
      return 'sent';
    } catch (error) {
      logger.warn({ err: error, notice: notice.kind }, 'owner notice not delivered');
      return 'failed';
    }
  }
}

/** A notice as a Telegram HTML message. */
export function renderNotice(t: Translate, notice: OwnerNotice): string {
  switch (notice.kind) {
    case 'accounts_need_reauth':
      return [
        `<b>${escapeHtml(t('notice.reauth.title', { n: notice.accounts.length }))}</b>`,
        '',
        ...notice.accounts.map(
          (a) =>
            `• <b>${escapeHtml(a.service)}</b> · ${escapeHtml(a.account)}: <a href="${escapeHtml(a.url)}">${escapeHtml(t('notice.reauth.action'))}</a>` +
            (a.reason ? `\n  <i>${escapeHtml(a.reason)}</i>` : ''),
        ),
        '',
        escapeHtml(t('notice.reauth.why', { n: notice.accounts.length })),
      ].join('\n');
    case 'trigger_fired':
      return [
        `<b>${escapeHtml(t('notice.trigger.title', { name: notice.trigger }))}</b>`,
        `${escapeHtml(notice.service)} · ${escapeHtml(notice.account)}${notice.from ? ` · ${escapeHtml(notice.from)}` : ''}`,
        ...(notice.title ? [`<i>${escapeHtml(notice.title)}</i>`] : []),
        '',
        escapeHtml(notice.preview),
        ...(notice.summary
          ? ['', `<b>${escapeHtml(t('notice.trigger.ai'))}</b> ${escapeHtml(notice.summary)}`]
          : []),
        '',
        `<a href="${escapeHtml(notice.url)}">${escapeHtml(t('notice.trigger.open'))}</a>`,
      ].join('\n');
    case 'confirmation_waiting':
      return [
        `<b>${escapeHtml(t('email.confirm.subject'))}</b>`,
        '',
        escapeHtml(t('email.confirm.body', { ...notice, minutes: notice.expiresMinutes })),
        `<a href="${escapeHtml(notice.url)}">${escapeHtml(t('email.confirm.cta'))}</a>`,
      ].join('\n');
    case 'security':
      return [
        `<b>${escapeHtml(t(`notice.security.${notice.event}.title`, { brand: BRAND.name }))}</b>`,
        ...(notice.subject ? [escapeHtml(notice.subject)] : []),
        '',
        escapeHtml(t(`notice.security.${notice.event}.fix`)),
        `<a href="${escapeHtml(notice.url)}">${escapeHtml(t(`notice.security.${notice.event}.cta`))}</a>`,
      ].join('\n');
    case 'ops_alert':
      return [
        `<b>${escapeHtml(t(opsAlertTitle(notice), { brand: BRAND.name }))}</b>`,
        '',
        ...opsAlertLines(t, notice).map(escapeHtml),
        '',
        `<a href="${escapeHtml(notice.url)}">${escapeHtml(t('notice.ops.open'))}</a>`,
      ].join('\n');
    case 'ai_key_rejected':
      return [
        `<b>${escapeHtml(t('notice.aiKey.rejected', { provider: notice.provider, key: notice.key }))}</b>`,
        `<i>${escapeHtml(notice.reason)}</i>`,
        '',
        escapeHtml(t('notice.aiKey.rejectedWhy', { name: notice.trigger })),
        `<a href="${escapeHtml(notice.url)}">${escapeHtml(t('notice.aiKey.open'))}</a>`,
      ].join('\n');
    case 'trigger_paused':
      return [
        `<b>${escapeHtml(t(notice.reason === 'limit' ? 'notice.trigger.paused' : 'notice.trigger.aiLimit', { name: notice.trigger, n: notice.limit }))}</b>`,
        '',
        escapeHtml(t('notice.trigger.pausedWhy')),
        `<a href="${escapeHtml(notice.url)}">${escapeHtml(t('notice.trigger.change'))}</a>`,
      ].join('\n');
  }
}
