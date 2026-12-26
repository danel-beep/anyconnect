import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { users } from '../db/schema.js';
import { type Locale, type LocaleSignals, resolveLocale } from '../lib/locale.js';

/**
 * The columns a query selects to know a user's language (with `users` in its FROM), so a list of
 * people (a team's owners, a batch of notices) costs no extra statement: pass the row to
 * `resolveLocale`. The Telegram language is the hub bot's linked chat's (one indexed row per user).
 */
export const localeColumns = {
  chosen: users.locale,
  web: users.webLocale,
  telegram: sql<
    string | null
  >`(select nc.locale from notification_channels nc where nc.user_id = "users"."id" and nc.kind = 'telegram' and nc.verified_at is not null)`,
} as const;

/** One user's language (`resolveLocale`): their choice, the browser's at sign-in, Telegram's, English. */
export async function userLocale(db: Db, userId: string): Promise<Locale> {
  const [row] = await db.select(localeColumns).from(users).where(eq(users.id, userId)).limit(1);
  return resolveLocale((row ?? {}) as LocaleSignals);
}

/**
 * Remembers the language the site was shown in, for when the person is away from the browser.
 * Written only when it changed (sign-ins are frequent, the language rarely changes).
 */
export async function rememberWebLocale(db: Db, userId: string, locale: Locale): Promise<void> {
  await db
    .update(users)
    .set({ webLocale: locale })
    .where(sql`${users.id} = ${userId} and ${users.webLocale} is distinct from ${locale}`);
}
