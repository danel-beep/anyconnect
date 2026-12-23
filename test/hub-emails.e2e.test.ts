import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser } from '../src/core/identity.js';
import type { OwnerNotice } from '../src/core/owner-notices.js';
import { users, workspaceMembers } from '../src/db/schema.js';
import { type MailMessage, MemoryMailer } from '../src/mail/mailer.js';
import { optionalEmailOf } from '../src/notices/email-preferences.js';
import { EmailOwnerNotifier, emailOf } from '../src/notices/owner-email.js';
import { composeEmail, type EmailContent } from '../src/web/emails.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from './helpers.js';

/**
 * Every email the hub sends on its own: well-formed HTML and plain text in the reader's language,
 * links only to the hub, the headers mail apps and spam filters look at, a one-click way out of the
 * optional ones, and one email per occasion even when a send is retried.
 */
describe('hub emails', () => {
  const URL_ = 'https://manyplug.example';
  const notices: OwnerNotice[] = [
    {
      kind: 'trigger_fired',
      trigger: 'VIP <mail>',
      service: 'Gmail',
      account: 'Work',
      from: 'Bob <bob@acme.com>',
      title: 'Contract',
      preview: 'Please sign <script>alert(1)</script> https://example.com/' + 'x'.repeat(120),
      summary: 'Drafted a reply.',
      url: `${URL_}/app/triggers`,
    },
    {
      kind: 'confirmation_waiting',
      action: 'Send message',
      service: 'Telegram',
      account: 'main',
      url: `${URL_}/confirm/pc_1`,
      expiresMinutes: 30,
    },
    {
      kind: 'accounts_need_reauth',
      accounts: [
        { service: 'Gmail', account: 'Work', reason: 'revoked', url: `${URL_}/app/accounts/a` },
        { service: 'Slack', account: 'Team', reason: null, url: `${URL_}/app/accounts/b` },
      ],
    },
    { kind: 'security', event: 'sign_in', subject: 'Chrome on macOS', url: `${URL_}/app/settings` },
    { kind: 'trigger_paused', trigger: 'VIP', reason: 'limit', limit: 50, url: `${URL_}/app/triggers` },
    {
      kind: 'ai_key_rejected',
      provider: 'OpenAI',
      key: 'Main',
      trigger: 'VIP',
      reason: 'Incorrect API key',
      url: `${URL_}/app/ai-keys`,
    },
    {
      kind: 'ops_alert',
      items: [{ type: 'problem', component: 'mcp', status: 'down', detail: null, minutes: 5 }],
      url: `${URL_}/admin/system`,
    },
  ];
  const signIn: EmailContent = {
    tag: 'auth.sign_in_link',
    subject: 'email.signIn.subject',
    paragraphs: ['email.signIn.body', 'email.signIn.ignore'],
    cta: { label: 'email.signIn.cta', url: `${URL_}/login/email/confirm?token=tok_secret` },
    vars: { minutes: 15 },
    footer: 'email.signIn.footer',
  };
  const contents = [...notices.map((n) => emailOf(n, URL_)!), signIn];

  it('renders every email as a well-formed page and as plain text, in EN and RU', () => {
    for (const content of contents) {
      const mails: Record<string, MailMessage> = {};
      for (const locale of ['en', 'ru'] as const) {
        const group = optionalEmailOf(content.tag);
        const mail = composeEmail({ email: 'ann@example.com', name: 'Ann Lee', locale }, content, {
          billingUrl: `${URL_}/app/billing`,
          unsubscribeUrl: group ? `${URL_}/email/unsubscribe?t=x.y` : undefined,
        });
        mails[locale] = mail;
        const where = `${content.tag} ${locale}`;
        expect(mail.html, where).toMatch(/^<!doctype html><html lang="(en|ru)" dir="ltr"><head>/);
        expect(mail.html, where).toContain('<meta charset="utf-8">');
        expect(mail.html, where).toContain('name="viewport"');
        expect(mail.html, where).toContain('name="color-scheme" content="light dark"');
        expect(mail.html, where).toContain('</body></html>');
        // Third-party text never becomes markup.
        expect(mail.html, where).not.toMatch(/<script|<mail>|<bob@/i);
        // Links lead only to the hub.
        for (const [, href] of mail.html.matchAll(/href="([^"]+)"/g))
          expect(href, where).toMatch(/^https:\/\/manyplug\.example\//);
        expect(mail.text, where).not.toMatch(/<\/?(p|a|div|b)\b/);
        expect(mail.subject, where).not.toMatch(/[\r\n]|\{|\}/);
        expect(`${mail.text}${mail.html}`, where).not.toMatch(/\{[a-z]+\}/);
        expect(mail.headers?.['Auto-Submitted'], where).toBe('auto-generated');
        if (group) {
          expect(mail.headers?.['List-Unsubscribe'], where).toBe(`<${URL_}/email/unsubscribe?t=x.y>`);
          expect(mail.headers?.['List-Unsubscribe-Post'], where).toBe('List-Unsubscribe=One-Click');
          expect(mail.text, where).toContain(`${URL_}/email/unsubscribe?t=x.y`);
        } else {
          expect(mail.headers?.['List-Unsubscribe'], where).toBeUndefined();
        }
      }
      expect(mails.ru!.subject, content.tag).not.toBe(mails.en!.subject);
      expect(mails.ru!.text).toContain('Здравствуйте, Ann!');
      expect(mails.en!.text).toContain('Hi Ann,');
    }
  });

  it('keeps the footer to the point: no plan link in notices about safety or triggers', () => {
    for (const notice of notices.filter((n) => n.kind !== 'ops_alert')) {
      const mail = composeEmail({ email: 'a@b.c', name: null, locale: 'en' }, emailOf(notice, URL_)!, {
        billingUrl: `${URL_}/app/billing`,
      });
      expect(mail.text, notice.kind).not.toContain('Manage your plan');
    }
  });

  describe('delivery', () => {
    let hub: TestHub;
    const mailer = new MemoryMailer();
    let seq = 0;
    const person = (locale: 'en' | 'ru' | null = 'en') =>
      createUser(hub.services.db, {
        email: `mail${++seq}@example.com`,
        password: 'correct horse battery',
      }).then(async (p) => {
        await hub.services.db.update(users).set({ locale }).where(eq(users.id, p.user.id));
        return p;
      });
    const trigger = notices[0]!;
    const mailTo = (email: string) => mailer.sent.filter((m) => m.to === email);

    beforeAll(async () => {
      await resetDatabase();
      hub = await startTestHub({
        env: { MAIL_FROM: 'Manyplug <hello@manyplug.example>' },
        mailer,
        seed: false,
      });
    });

    afterAll(async () => {
      await hub?.close();
    });

    it('turns trigger emails off with one click and back on from the page', async () => {
      const { user } = await person('ru');
      const s = hub.services;
      const notifier = new EmailOwnerNotifier({
        db: s.db,
        mailer,
        publicUrl: hub.baseUrl,
        logger: s.logger,
        preferences: s.emailPreferences,
      });
      expect(await notifier.notify(user.id, trigger)).toBe('sent');
      const [mail] = mailTo(user.email);
      expect(mail!.subject).toBe('Триггер «VIP <mail>»');
      const link = /^<(.+)>$/.exec(mail!.headers!['List-Unsubscribe']!)![1]!;
      expect(link.startsWith(`${hub.baseUrl}/email/unsubscribe?t=`)).toBe(true);

      // Opening the link (a mail scanner does) only asks.
      const page = await fetch(link);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('data-email-pref="ask"');
      expect(await hub.services.emailPreferences.turnedOff(user.id)).toEqual([]);

      // The mail app's own Unsubscribe button.
      const click = await fetch(link, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      });
      expect(click.status).toBe(200);
      expect(await hub.services.emailPreferences.turnedOff(user.id)).toEqual(['triggers']);
      expect(await notifier.notify(user.id, trigger)).toBe('no_channel');
      expect(mailTo(user.email)).toHaveLength(1);
      // Mail the account needs still comes.
      expect(await notifier.notify(user.id, notices[3]!)).toBe('sent');

      const back = await fetch(link, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'on=1',
      });
      expect(await back.text()).toContain('data-email-pref="on"');
      expect(await hub.services.emailPreferences.turnedOff(user.id)).toEqual([]);
    });

    it('refuses a link that was changed or made up', async () => {
      const { user } = await person();
      const good = await hub.services.emailPreferences.token(user.id, 'triggers');
      const other = await person();
      const [body, sig] = good.split('.');
      const forged = `${Buffer.from(`${other.user.id}|triggers`).toString('base64url')}.${sig}`;
      for (const t of [forged, `${body}.x${sig!.slice(1)}`, 'nonsense', '']) {
        const res = await fetch(`${hub.baseUrl}/email/unsubscribe?t=${encodeURIComponent(t)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'List-Unsubscribe=One-Click',
        });
        expect(res.status).toBe(404);
      }
      expect(await hub.services.emailPreferences.turnedOff(other.user.id)).toEqual([]);
    });

    it('lets the person choose in Settings', async () => {
      const { user } = await person();
      const browser = new TestBrowser(hub.baseUrl);
      expect((await browser.login(user.email, 'correct horse battery')).status).toBe(303);
      const html = await (await browser.request('/app/settings')).text();
      expect(html).toContain('id="emails"');
      const csrf = TestBrowser.hiddenInputs(html).csrf!;
      const res = await browser.request('/app/settings/emails', {
        form: { csrf, triggers: '1' },
      });
      expect(res.status).toBe(303);
      expect(await hub.services.emailPreferences.turnedOff(user.id)).toEqual(['plan']);
    });

    it('sends one email per owner when a batch is retried after a failure', async () => {
      const { user: a, workspace } = await person();
      const { user: b } = await person();
      await hub.services.db
        .insert(workspaceMembers)
        .values({ workspaceId: workspace.id, userId: b.id, role: 'owner' });
      // The provider takes the first owner's email, then fails on the second one once.
      let failNext = true;
      const send = mailer.send.bind(mailer);
      mailer.send = async (m) => {
        if (m.to === b.email && failNext) {
          failNext = false;
          throw new Error('provider down');
        }
        return send(m);
      };
      const content: EmailContent = {
        tag: 'billing.payment_failed',
        subject: 'email.paymentFailed.subject',
        paragraphs: ['email.paymentFailed.body'],
        cta: { label: 'email.paymentFailed.cta', url: `${hub.baseUrl}/app/billing` },
        vars: {},
        plan: 'pro',
      };
      try {
        expect(await hub.services.notices.notify(workspace.id, 'payment_failed', 'k1', content)).toBe(
          'failed',
        );
        expect(await hub.services.notices.notify(workspace.id, 'payment_failed', 'k1', content)).toBe('sent');
        expect(await hub.services.notices.notify(workspace.id, 'payment_failed', 'k1', content)).toBe(
          'duplicate',
        );
      } finally {
        mailer.send = send;
      }
      expect(mailTo(a.email)).toHaveLength(1);
      expect(mailTo(b.email)).toHaveLength(1);
    });
  });
});
