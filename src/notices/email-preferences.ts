import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { users } from '../db/schema.js';
import { hmac, safeEqual } from '../lib/crypto.js';

/**
 * Emails a person can turn off. Everything else the hub sends is needed to use the account and
 * always goes out: sign-in links, security notices, accounts that need a new sign-in, actions that
 * wait for an OK, payment problems, the monthly limit, alerts to the hub's admins.
 */
export const OPTIONAL_EMAILS = ['triggers', 'plan'] as const;
export type OptionalEmail = (typeof OPTIONAL_EMAILS)[number];

/** Mail tags (`EmailContent.tag`) by group; a tag that is not here is always sent. */
const GROUP_OF_TAG: Record<string, OptionalEmail> = {
  'notice.trigger_fired': 'triggers',
  'notice.trigger_paused': 'triggers',
  'notice.ai_key_rejected': 'triggers',
  'billing.trial_ending': 'plan',
  'referral.reward': 'plan',
};

/** The group a mail can be turned off with, or undefined for mail that always goes out. */
export const optionalEmailOf = (tag: string): OptionalEmail | undefined => GROUP_OF_TAG[tag];

const isOptional = (value: string): value is OptionalEmail =>
  (OPTIONAL_EMAILS as readonly string[]).includes(value);

/**
 * Which optional emails a person gets, and the unsubscribe links in them (`List-Unsubscribe`, one
 * click per RFC 8058). The link names the person and the group and is signed with a hub data key,
 * so it works without signing in, for as long as the mail is kept, and only for that one switch.
 */
export class EmailPreferences {
  constructor(private readonly deps: { db: Db; key: () => Promise<Buffer>; publicUrl: string }) {}

  private async sign(userId: string, group: OptionalEmail): Promise<string> {
    return hmac(await this.deps.key(), `email-opt-out|${userId}|${group}`).slice(0, 32);
  }

  async token(userId: string, group: OptionalEmail): Promise<string> {
    const body = Buffer.from(`${userId}|${group}`, 'utf8').toString('base64url');
    return `${body}.${await this.sign(userId, group)}`;
  }

  /** The unsubscribe page for this person and group. */
  async unsubscribeUrl(userId: string, group: OptionalEmail): Promise<string> {
    return `${this.deps.publicUrl}/email/unsubscribe?t=${await this.token(userId, group)}`;
  }

  /** Who and what a token is for, if the hub signed it. */
  async read(token: string | undefined): Promise<{ userId: string; group: OptionalEmail } | undefined> {
    const [body, sig, extra] = (token ?? '').split('.');
    if (!body || !sig || extra !== undefined || body.length > 200) return undefined;
    const [userId, group, more] = Buffer.from(body, 'base64url').toString('utf8').split('|');
    if (!userId || !group || more !== undefined || !isOptional(group)) return undefined;
    return safeEqual(sig, await this.sign(userId, group)) ? { userId, group } : undefined;
  }

  /** The optional emails the person turned off. */
  async turnedOff(userId: string): Promise<OptionalEmail[]> {
    const [row] = await this.deps.db
      .select({ off: users.emailOptOut })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return (row?.off ?? []).filter(isOptional);
  }

  /** Turns a group on or off. Idempotent; false when the user does not exist. */
  async set(userId: string, group: OptionalEmail, on: boolean): Promise<boolean> {
    const rows = await this.deps.db
      .update(users)
      .set({
        emailOptOut: on
          ? sql`array_remove(${users.emailOptOut}, ${group})`
          : sql`array_append(array_remove(${users.emailOptOut}, ${group}), ${group})`,
      })
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    return rows.length > 0;
  }
}
