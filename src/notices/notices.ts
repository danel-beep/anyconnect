import { and, eq } from 'drizzle-orm';
import { localeColumns } from '../core/user-locale.js';
import type { Db } from '../db/client.js';
import { sentNotices, users, workspaceMembers } from '../db/schema.js';
import { resolveLocale } from '../lib/locale.js';
import type { Logger } from '../logger.js';
import type { Mailer } from '../mail/mailer.js';
import { composeEmail, type EmailContent } from '../web/emails.js';
import type { Locale } from '../web/i18n.js';
import { type EmailPreferences, optionalEmailOf } from './email-preferences.js';

export type NoticeOutcome = 'sent' | 'duplicate' | 'no_mailer' | 'no_recipient' | 'failed';

/**
 * Emails to a workspace's owners, each sent once per occasion: `(workspace, kind, key)` is claimed
 * in `sent_notices` before sending, so retries, several instances and repeated triggers send one
 * email. A failed send releases the claim and the next trigger tries again; each email carries an
 * idempotency key of the occasion and the recipient, so the owners who already got it on the
 * failed try do not get it twice. Optional mail (`optionalEmailOf`) skips owners who turned it off
 * and carries their unsubscribe link. Without a mailer (`MAIL_PROVIDER=none`) nothing is claimed
 * or sent.
 */
export class NoticeService {
  constructor(
    private readonly deps: {
      db: Db;
      mailer: Mailer | undefined;
      publicUrl: string;
      logger: Logger;
      preferences: EmailPreferences;
    },
  ) {}

  get enabled(): boolean {
    return this.deps.mailer !== undefined;
  }

  async notify(
    workspaceId: string,
    kind: string,
    key: string,
    content: EmailContent,
  ): Promise<NoticeOutcome> {
    const mailer = this.deps.mailer;
    if (!mailer) return 'no_mailer';
    const group = optionalEmailOf(content.tag);
    const recipients = (await this.owners(workspaceId)).filter((r) => !group || !r.optOut.includes(group));
    if (!recipients.length) return 'no_recipient';
    const [claimed] = await this.deps.db
      .insert(sentNotices)
      .values({ workspaceId, kind, key })
      .onConflictDoNothing()
      .returning({ kind: sentNotices.kind });
    if (!claimed) return 'duplicate';
    try {
      for (const to of recipients) {
        await mailer.send(
          composeEmail(to, content, {
            billingUrl: `${this.deps.publicUrl}/app/billing`,
            unsubscribeUrl: group ? await this.deps.preferences.unsubscribeUrl(to.id, group) : undefined,
            idempotencyKey: `notice:${workspaceId}:${kind}:${key}:${to.id}`,
          }),
        );
      }
      this.deps.logger.info({ workspaceId, kind, mailer: mailer.id }, 'notice sent');
      return 'sent';
    } catch (err) {
      await this.deps.db
        .delete(sentNotices)
        .where(
          and(eq(sentNotices.workspaceId, workspaceId), eq(sentNotices.kind, kind), eq(sentNotices.key, key)),
        );
      this.deps.logger.warn({ workspaceId, kind, err }, 'notice not sent');
      return 'failed';
    }
  }

  async wasSent(workspaceId: string, kind: string, key: string): Promise<boolean> {
    const [row] = await this.deps.db
      .select({ kind: sentNotices.kind })
      .from(sentNotices)
      .where(
        and(eq(sentNotices.workspaceId, workspaceId), eq(sentNotices.kind, kind), eq(sentNotices.key, key)),
      )
      .limit(1);
    return Boolean(row);
  }

  private async owners(workspaceId: string) {
    const rows = await this.deps.db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        ...localeColumns,
        optOut: users.emailOptOut,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.role, 'owner'),
          eq(users.status, 'active'),
        ),
      );
    return rows.map((r) => ({
      id: r.id,
      optOut: r.optOut,
      email: r.email,
      name: r.name,
      locale: resolveLocale(r),
    }));
  }
}
