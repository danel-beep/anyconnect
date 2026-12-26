import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser } from '../src/core/identity.js';
import { notificationChannels, users } from '../src/db/schema.js';
import {
  formatAgo,
  formatDate,
  formatMoment,
  formatNumber,
  formatUsd,
  fromAcceptLanguage,
  resolveLocale,
} from '../src/lib/locale.js';
import { MemoryMailer } from '../src/mail/mailer.js';
import { EmailOwnerNotifier } from '../src/notices/owner-email.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from './helpers.js';

/**
 * One language per person everywhere the hub speaks to them: their choice in Settings, else the
 * browser's (saved at sign-in), else their Telegram app's, else English; numbers and dates written
 * the same way for a language on every page and in every email.
 */
describe('the person’s language', () => {
  it('reads the browser’s preference by its weights', () => {
    expect(fromAcceptLanguage('ru-RU,ru;q=0.9,en;q=0.8')).toBe('ru');
    expect(fromAcceptLanguage('de-DE,de;q=0.9,ru;q=0.7,en;q=0.5')).toBe('ru');
    expect(fromAcceptLanguage('en;q=0.4, ru;q=0.6')).toBe('ru');
    expect(fromAcceptLanguage('de, fr;q=0.8')).toBeUndefined();
    expect(fromAcceptLanguage('ru;q=0, en')).toBe('en');
    expect(fromAcceptLanguage('*')).toBeUndefined();
    expect(fromAcceptLanguage(undefined)).toBeUndefined();
  });

  it('decides choice → browser → Telegram → English', () => {
    expect(resolveLocale({ chosen: 'en', web: 'ru', telegram: 'ru' })).toBe('en');
    expect(resolveLocale({ chosen: null, web: 'ru', telegram: 'en' })).toBe('ru');
    expect(resolveLocale({ chosen: null, web: null, telegram: 'ru-RU' })).toBe('ru');
    expect(resolveLocale({ chosen: null, web: null, telegram: 'de' })).toBe('en');
    expect(resolveLocale({})).toBe('en');
  });

  it('writes numbers, money and dates the language’s way', () => {
    const at = new Date('2026-12-01T15:04:00Z');
    expect(formatNumber('en', 12345)).toBe('12,345');
    expect(formatNumber('ru', 12345)).toBe('12\u00a0345');
    expect(formatUsd('en', 29)).toBe('$29');
    expect(formatUsd('ru', 1234.5)).toMatch(/^1\u00a0234,50\u00a0\$$/);
    expect(formatDate('en', at)).toBe('1\u00a0Dec\u00a02026');
    expect(formatDate('ru', at)).toBe('1\u00a0дек.\u00a02026\u00a0г.');
    expect(formatMoment('en', at)).toBe('1 December 2026 at 15:04 UTC');
    expect(formatMoment('ru', at)).toBe('1 декабря 2026 г. в 15:04 UTC');
    expect(formatAgo('ru', new Date(at.getTime() - 5 * 60_000), at.getTime())).toBe('5 минут назад');
  });

  describe('across channels', () => {
    let hub: TestHub;
    const mailer = new MemoryMailer();
    let seq = 0;
    const person = async () => {
      const email = `lang${++seq}@example.com`;
      const { user } = await createUser(hub.services.db, { email, password: 'correct horse battery' });
      return { id: user.id, email };
    };
    const webLocale = async (id: string) =>
      (await hub.services.db.select({ l: users.webLocale }).from(users).where(eq(users.id, id)))[0]!.l;

    beforeAll(async () => {
      await resetDatabase();
      hub = await startTestHub({ mailer, seed: false });
    });
    afterAll(async () => {
      await hub?.close();
    });

    it('opens pages in the browser’s language until the person picks one', async () => {
      const page = (headers: Record<string, string>) => fetch(`${hub.baseUrl}/login`, { headers });
      const ru = await page({ 'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8' });
      expect(await ru.text()).toContain('<html lang="ru"');
      expect(ru.headers.get('vary')).toMatch(/Accept-Language/);
      expect(await (await page({ 'accept-language': 'de-DE,de' })).text()).toContain('<html lang="en"');
      // The switch (cookie) and ?lang= win over the browser.
      expect(await (await page({ 'accept-language': 'ru', cookie: 'ac_lang=en' })).text()).toContain(
        '<html lang="en"',
      );
      const forced = await fetch(`${hub.baseUrl}/login?lang=en`, { headers: { 'accept-language': 'ru' } });
      expect(await forced.text()).toContain('<html lang="en"');
    });

    it('remembers the browser’s language at sign-in and writes emails in it', async () => {
      const p = await person();
      const browser = new TestBrowser(hub.baseUrl);
      browser.forgetCookie('ac_lang');
      browser.headers['accept-language'] = 'ru-RU,ru;q=0.9';
      expect((await browser.login(p.email, 'correct horse battery')).status).toBe(303);
      expect(await webLocale(p.id)).toBe('ru');

      const s = hub.services;
      const notifier = new EmailOwnerNotifier({
        db: s.db,
        mailer,
        publicUrl: hub.baseUrl,
        logger: s.logger,
        preferences: s.emailPreferences,
      });
      const notice = {
        kind: 'security',
        event: 'sign_in',
        subject: 'Chrome',
        url: `${hub.baseUrl}/app/settings`,
      } as const;
      expect(await notifier.notify(p.id, notice)).toBe('sent');
      expect(mailer.sent.at(-1)!.html).toContain('<html lang="ru"');
      expect(await s.users.locale(p.id)).toBe('ru');

      // A language picked in Settings wins everywhere.
      await s.users.setProfile(p.id, { locale: 'en' });
      expect(await notifier.notify(p.id, notice)).toBe('sent');
      expect(mailer.sent.at(-1)!.html).toContain('<html lang="en"');

      // The RU/EN switch is what an "automatic" person reads in now.
      await s.users.setProfile(p.id, { locale: null });
      await browser.request('/prefs/lang?to=en&next=/');
      expect(await webLocale(p.id)).toBe('en');
    });

    it('opens links handed out of a page in the person’s language', () => {
      const center = hub.services.confirmations;
      expect(center.confirmUrl('pc_1')).toBe(`${hub.baseUrl}/confirm/pc_1`);
      expect(center.confirmUrl('pc_1', 'en')).toBe(`${hub.baseUrl}/confirm/pc_1`);
      expect(center.confirmUrl('pc_1', 'ru')).toBe(`${hub.baseUrl}/confirm/pc_1?lang=ru`);
    });

    it('falls back to the Telegram app’s language for the bot’s messages', async () => {
      const p = await person();
      const s = hub.services;
      const code = await s.notificationChannels.startTelegramLink(p.id, null);
      await s.notificationChannels.completeTelegramLink(code, '777', '@ann', 'ru');
      expect((await s.notificationChannels.telegram(p.id))?.locale).toBe('ru');
      expect(await s.users.locale(p.id)).toBe('ru');
      await s.users.rememberWebLocale(p.id, 'en');
      expect((await s.notificationChannels.telegram(p.id))?.locale).toBe('en');
      const [row] = await s.db
        .select({ locale: notificationChannels.locale })
        .from(notificationChannels)
        .where(eq(notificationChannels.userId, p.id));
      expect(row?.locale).toBe('ru');
    });
  });
});
