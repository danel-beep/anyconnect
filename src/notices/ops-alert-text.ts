import type { OpsAlertItem, OwnerNotice } from '../core/owner-notices.js';
import type { Key, Translate } from '../web/i18n.js';

type OpsAlert = Extract<OwnerNotice, { kind: 'ops_alert' }>;

/** Bad news first: any open problem makes the whole alert a problem report. */
export function opsAlertTitle(notice: OpsAlert): Key {
  if (notice.items.every((item) => item.type === 'deadline')) return 'notice.ops.title.deadline';
  return notice.items.every((item) => item.type === 'recovered')
    ? 'notice.ops.title.ok'
    : 'notice.ops.title.problem';
}

/** The findings as plain lines in the admin's language (the Telegram and email notifiers escape them). */
export function opsAlertLines(t: Translate, notice: OpsAlert): string[] {
  return notice.items.flatMap((item) => line(t, item));
}

function line(t: Translate, item: OpsAlertItem): string[] {
  const component = 'component' in item ? t(`status.component.${item.component}` as Key) : '';
  switch (item.type) {
    case 'problem':
      return [
        `• ${t(item.status === 'down' ? 'notice.ops.down' : 'notice.ops.degraded', { component, n: item.minutes })}`,
        ...(item.detail ? [`  ${item.detail}`] : []),
      ];
    case 'recovered':
      return [`• ${t('notice.ops.recovered', { component, n: item.minutes })}`];
    case 'not_running':
      return [
        `• ${t('notice.ops.notRunning', {
          n: item.minutes,
          time: `${item.from.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
        })}`,
      ];
    case 'errors':
      return [
        `• ${t('notice.ops.errors', { n: item.count })}`,
        ...item.examples.map((e) => `  ${e.source}: ${e.message}`),
      ];
    case 'deadline':
      return [
        `• ${t(item.days === 0 ? 'notice.ops.deadlineToday' : 'notice.ops.deadline', {
          n: item.days,
          on: item.on,
          what: t(`deadline.${item.id}` as Key),
        })}`,
        `  ${t(`deadline.${item.id}.action` as Key)}`,
      ];
  }
}
