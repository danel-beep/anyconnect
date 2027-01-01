/**
 * Messages the hub sends to a workspace's owners on its own (not as an answer to them): today,
 * accounts that stopped working, what triggers report, changes to who can get into the account
 * and, for the hub's admins, problems of the hub itself. Each notice is plain data; a channel (`OwnerNotifier`) renders
 * it in the owner's language. New notices are new `kind`s; new channels (email, web push) are new
 * notifiers.
 */
export type OwnerNotice =
  | {
      kind: 'accounts_need_reauth';
      accounts: Array<{
        /** Service name, e.g. "Gmail". */
        service: string;
        /** Account label as the owner named it. */
        account: string;
        /** The service's own words (scrubbed), if any. */
        reason: string | null;
        /** Where the owner signs in again. */
        url: string;
      }>;
    }
  | {
      /** A trigger with the `notify` action matched (or a woken AI reports back). */
      kind: 'trigger_fired';
      trigger: string;
      /** Service name, e.g. "Telegram". */
      service: string;
      account: string;
      from: string | null;
      /** Chat title or email subject. */
      title: string | null;
      /** Start of the message or email (third-party text, shown as is). */
      preview: string;
      /** What the AI did, when it was woken. */
      summary: string | null;
      url: string;
    }
  | {
      /** A trigger's action waits for the owner's confirmation and they have no Telegram linked. */
      kind: 'confirmation_waiting';
      /** What it wants to do, e.g. "Send message". */
      action: string;
      service: string;
      account: string;
      /** The confirmation page. */
      url: string;
      /** It is cancelled after this long without an answer. */
      expiresMinutes: number;
    }
  | {
      /** A trigger reached the daily limit the user set (`limit`) or its AI key did (`ai_limit`). */
      kind: 'trigger_paused';
      trigger: string;
      reason: 'limit' | 'ai_limit';
      limit: number;
      url: string;
    }
  | {
      /** The AI provider refused a key a trigger woke the AI with (revoked, wrong); once a day. */
      kind: 'ai_key_rejected';
      /** Provider name, e.g. "OpenAI". */
      provider: string;
      /** The key's label. */
      key: string;
      /** The trigger whose run found it. */
      trigger: string;
      /** The provider's own words. */
      reason: string;
      /** The AI keys page. */
      url: string;
    }
  | {
      /** Something is wrong with the hub itself; only its admins get this (`src/ops/alerts.ts`). */
      kind: 'ops_alert';
      items: OpsAlertItem[];
      /** The admin panel's System page. */
      url: string;
    }
  | {
      /** Something changed about who can get into the account; the user should recognise it. */
      kind: 'security';
      event: SecurityEvent;
      /** What it concerns (the browser, the app, the passkey's name); empty when the event says it all. */
      subject: string;
      /** Where the user reviews or undoes it. */
      url: string;
    };

/**
 * One finding of an ops alert. `component` is a status page component (`web`, `mcp`, `messaging`...).
 * `problem`: it has been degraded or down for `minutes`; `recovered`: it works again after `minutes`;
 * `not_running`: nobody sampled the status for `minutes` from `from` (the hub or its jobs were not
 * running; learnt only once it runs again); `errors`: new or reopened groups in the error tracker;
 * `deadline`: a date the hub depends on is `days` away (`src/ops/deadlines.ts`).
 */
export type OpsAlertItem =
  | {
      type: 'problem';
      component: string;
      status: 'degraded' | 'down';
      detail: string | null;
      minutes: number;
    }
  | { type: 'recovered'; component: string; minutes: number }
  | { type: 'not_running'; from: Date; minutes: number }
  | { type: 'errors'; count: number; examples: Array<{ source: string; message: string }> }
  | { type: 'deadline'; id: string; on: string; days: number };

/**
 * `sign_in`: a sign-in from a browser the user has not used before. `app_connected` /
 * `token_created`: something new can use the workspace. `totp_removed` / `passkey_removed`: a
 * sign-in protection was turned off. `second_factor_failed`: someone passed the first sign-in step
 * (password, Google, email link) and keeps entering wrong second-step codes.
 */
export const SECURITY_EVENTS = [
  'sign_in',
  'app_connected',
  'token_created',
  'totp_removed',
  'passkey_removed',
  'second_factor_failed',
] as const;
export type SecurityEvent = (typeof SECURITY_EVENTS)[number];

/**
 * `sent`: delivered. `no_channel`: the owner has nowhere to receive it (not an error: the dashboard
 * shows the same). `failed`: the channel exists but is not reachable now; try again later.
 */
export type NoticeDelivery = 'sent' | 'no_channel' | 'failed';

export interface OwnerNotifier {
  notify(userId: string, notice: OwnerNotice): Promise<NoticeDelivery>;
  /** Whether this channel can reach the user at all (Telegram linked, email set up), without sending. */
  reachable(userId: string): Promise<boolean>;
}
