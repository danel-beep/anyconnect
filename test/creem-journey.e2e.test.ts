import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hmacHex } from '../src/billing/providers/signature.js';
import { RENEWAL_GRACE_DAYS } from '../src/billing/subscription-state.js';
import { createUser } from '../src/core/identity.js';
import type { Principal } from '../src/core/principal.js';
import { billingEvents, subscriptions } from '../src/db/schema.js';
import { MemoryMailer } from '../src/mail/mailer.js';
import { CREEM_HOST, FakeCreem } from './fake-creem.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from './helpers.js';

const DAY = 86_400_000;
const SECRET = 'whsec_creem_journey';
const PRICES = {
  prod_personal_month: 500,
  prod_personal_year: 5000,
  prod_pro_month: 1200,
  prod_pro_year: 12000,
};

/**
 * The whole paid life of a customer with Creem, through the dashboard and Creem's signed webhooks
 * shaped like its docs: buying from the Pro trial, renewals (also late), a failed payment and its
 * retries, plan changes, cancelling and taking it back, refunds, and forged, repeated or resent
 * webhooks. Each test is one new customer.
 */
describe('a customer’s paid life with Creem', () => {
  let hub: TestHub;
  let seq = 0;
  const mailer = new MemoryMailer();
  const creem = new FakeCreem({
    secret: SECRET,
    webhookUrl: () => `${hub.baseUrl}/billing/webhook/creem`,
    prices: PRICES,
  });

  /** A new customer signed in to the dashboard, still in their Pro trial. */
  const customer = async () => {
    const email = `buyer${++seq}@example.com`;
    const { user, workspace } = await createUser(hub.services.db, {
      email,
      password: 'correct horse battery',
      name: `Buyer ${seq}`,
    });
    const browser = new TestBrowser(hub.baseUrl);
    expect((await browser.login(email, 'correct horse battery')).status).toBe(303);
    const principal: Principal = {
      kind: 'api_token',
      userId: user.id,
      workspaceId: workspace.id,
      scopes: ['mcp'],
    };
    const ent = () => hub.services.entitlements.entitlements(workspace.id);
    const row = async () => (await hub.services.entitlements.subscription(workspace.id))!;
    const page = async () => (await browser.request('/app/billing')).text();
    const csrf = async () => TestBrowser.hiddenInputs(await page()).csrf!;
    const post = async (path: string, form: Record<string, string>) =>
      browser.request(path, { form: { csrf: await csrf(), ...form } });
    /** Buys through the dashboard and pays on Creem's page. */
    const buy = async (plan: string, interval: 'month' | 'year' = 'month') => {
      const res = await post('/app/billing/checkout', { plan, interval });
      expect(res.status).toBe(303);
      const url = res.headers.get('location')!;
      expect(url.startsWith(`${CREEM_HOST}/checkout/`)).toBe(true);
      const paid = await creem.pay(url);
      expect(paid.statuses).toEqual([200, 200, 200]);
      return paid.sub;
    };
    /** Time passes: the paid period (Creem's and the hub's copy) ends `ms` from now. */
    const periodEndsIn = async (ms: number) => {
      const end = new Date(Date.now() + ms);
      const sub = await row();
      if (sub.externalId && creem.subs.has(sub.externalId)) creem.get(sub.externalId).periodEnd = end;
      await hub.services.db
        .update(subscriptions)
        .set({ currentPeriodEnd: end })
        .where(eq(subscriptions.workspaceId, workspace.id));
    };
    const events = () =>
      hub.services.db.select().from(billingEvents).where(eq(billingEvents.workspaceId, workspace.id));
    return { user, workspace, principal, browser, ent, row, page, post, buy, periodEndsIn, events };
  };

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({
      seed: false,
      mailer,
      billingFetch: creem.fetch,
      env: {
        BILLING_PROVIDER: 'creem',
        CREEM_API_KEY: 'creem_test_journey',
        CREEM_WEBHOOK_SECRET: SECRET,
        CREEM_PRICE_PERSONAL_MONTH: 'prod_personal_month',
        CREEM_PRICE_PERSONAL_YEAR: 'prod_personal_year',
        CREEM_PRICE_PRO_MONTH: 'prod_pro_month',
        CREEM_PRICE_PRO_YEAR: 'prod_pro_year',
        MAIL_PROVIDER: 'log',
      },
    });
  });

  afterAll(async () => {
    await hub?.close();
  });

  it('buys Personal from the Pro trial: one checkout, three racing webhooks, the plan’s limits', async () => {
    const c = await customer();
    // A new customer is on the free plan with its Pro trial.
    expect(await c.ent()).toMatchObject({ plan: { id: 'free' }, phase: { kind: 'trial' } });
    expect((await c.ent()).limits.accounts).toBeNull();

    const sub = await c.buy('personal');
    const checkout = creem.calls.find(
      (call) => call.path === '/checkouts' && call.body.metadata.workspace_id === c.workspace.id,
    );
    expect(checkout?.body).toMatchObject({
      product_id: 'prod_personal_month',
      units: 1,
      customer: { email: c.user.email },
      metadata: { workspace_id: c.workspace.id, plan: 'personal', user_id: c.user.id },
    });
    // The trial gives way to the plan that was bought, with its own limits.
    expect(await c.ent()).toMatchObject({ plan: { id: 'personal' }, phase: undefined });
    expect((await c.ent()).limits).toMatchObject({ actions: 10_000, accounts: 15 });
    expect(await c.row()).toMatchObject({
      provider: 'creem',
      externalId: sub.id,
      customerId: sub.customerId,
      status: 'active',
      interval: 'month',
      cancelAtPeriodEnd: false,
    });
    expect((await c.row()).currentPeriodEnd!.toISOString()).toBe(sub.periodEnd.toISOString());
    // Each of the three events is written once.
    expect(await c.events()).toHaveLength(3);
    const html = await c.page();
    expect(html).toContain('Creem (test mode)');
    // Buying the same plan again is refused rather than charged twice.
    const again = await c.post('/app/billing/checkout', { plan: 'personal', interval: 'month' });
    expect(again.headers.get('location')).toBe('/app/billing');
    expect(creem.calls.filter((call) => call.body?.metadata?.workspace_id === c.workspace.id)).toHaveLength(
      1,
    );
  });

  it('renews, and keeps the plan while a late renewal webhook is on its way', async () => {
    const c = await customer();
    const sub = await c.buy('pro');
    // The period ended a few hours ago and Creem has not said how the renewal went yet.
    await c.periodEndsIn(-3 * 3_600_000);
    expect((await c.ent()).plan.id).toBe('pro');
    creem.renew(sub.id);
    expect((await creem.deliver()).map((e) => e.status)).toEqual([200]);
    expect((await c.row()).currentPeriodEnd!.getTime()).toBe(sub.periodEnd.getTime());
    expect(sub.periodEnd.getTime()).toBeGreaterThan(Date.now() + 25 * DAY);
    expect((await c.ent()).plan.id).toBe('pro');
    // Without any word from Creem the plan ends after the grace.
    await c.periodEndsIn(-(RENEWAL_GRACE_DAYS * DAY + 60_000));
    expect((await c.ent()).plan.id).toBe('free');
  });

  it('keeps the plan through a failed payment and Creem’s retries, then ends it when they give up', async () => {
    const c = await customer();
    const sub = await c.buy('pro');
    // Creem keeps the old period end on a failed renewal.
    await c.periodEndsIn(-DAY);
    creem.failRenewal(sub.id, 'past_due');
    await creem.deliver();
    expect(await c.row()).toMatchObject({ status: 'past_due' });
    expect((await c.row()).currentPeriodEnd!.getTime()).toBeLessThan(Date.now());
    expect((await c.ent()).plan.id).toBe('pro');
    const html = await c.page();
    expect(html).toContain('Последний платёж не прошёл');
    // No "renews on" a date that has passed next to it.
    expect(html).not.toContain('Продление');
    // `unpaid` is Creem still retrying, not the end.
    creem.failRenewal(sub.id, 'unpaid');
    await creem.deliver();
    expect(await c.row()).toMatchObject({ status: 'past_due' });
    expect((await c.ent()).plan.id).toBe('pro');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      mailer.sent.filter((m) => m.to === c.user.email && m.tag === 'billing.payment_failed'),
    ).toHaveLength(1);
    // A retry goes through: paid again.
    creem.renew(sub.id);
    await creem.deliver();
    expect(await c.row()).toMatchObject({ status: 'active' });
    // The next renewal fails for good: the subscription expires and the plan is Free.
    creem.failRenewal(sub.id, 'past_due');
    creem.end(sub.id, 'subscription.expired');
    await creem.deliver();
    expect(await c.row()).toMatchObject({ status: 'canceled' });
    expect((await c.ent()).plan.id).toBe('free');
  });

  it('changes the plan and the period in place, without a second checkout', async () => {
    const c = await customer();
    const sub = await c.buy('pro');
    // More accounts than Personal allows, connected while on Pro.
    const add = (n: number) =>
      hub.services.accounts.create(
        c.workspace.id,
        { connectorId: 'demo', label: `Demo ${n}`, credentials: { secret: `s-${n}` } },
        { userId: c.user.id },
      );
    for (let n = 1; n <= 16; n++) await add(n);
    const down = await c.post('/app/billing/checkout', { plan: 'personal', interval: 'month' });
    expect(down.headers.get('location')).toBe('/app/billing');
    expect(creem.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: `/subscriptions/${sub.id}/upgrade`,
      body: { product_id: 'prod_personal_month', update_behavior: 'proration-charge-immediately' },
    });
    await creem.deliver();
    expect(await c.ent()).toMatchObject({ plan: { id: 'personal' } });
    expect(await c.row()).toMatchObject({ externalId: sub.id, interval: 'month' });
    // As the pricing FAQ says: going smaller keeps the extra accounts, but no new ones can be added.
    expect(await hub.services.entitlements.accountsUsed(c.workspace.id)).toBe(16);
    await expect(add(17)).rejects.toMatchObject({ code: 'plan_limit' });

    await c.post('/app/billing/checkout', { plan: 'pro', interval: 'year' });
    expect(creem.calls.at(-1)?.body).toMatchObject({ product_id: 'prod_pro_year' });
    await creem.deliver();
    expect(await c.row()).toMatchObject({ planId: 'pro', interval: 'year', externalId: sub.id });
    expect(creem.calls.filter((call) => call.body?.metadata?.workspace_id === c.workspace.id)).toHaveLength(
      1,
    );
  });

  it('cancels at the period end, takes it back, and moves to Free when the period is over', async () => {
    const c = await customer();
    const sub = await c.buy('personal');
    await c.post('/app/billing/cancel', {});
    expect(creem.calls.at(-1)).toMatchObject({
      path: `/subscriptions/${sub.id}/cancel`,
      body: { mode: 'scheduled', onExecute: 'cancel' },
    });
    // Shown at once, confirmed by the webhook.
    expect(await c.row()).toMatchObject({ cancelAtPeriodEnd: true, status: 'active' });
    await creem.deliver();
    expect(await c.row()).toMatchObject({ cancelAtPeriodEnd: true, status: 'active' });
    expect((await c.ent()).plan.id).toBe('personal');
    expect(await c.page()).toContain('тариф действует до');

    await c.post('/app/billing/cancel', { undo: '1' });
    expect(creem.calls.at(-1)).toMatchObject({ path: `/subscriptions/${sub.id}/resume` });
    await creem.deliver();
    expect(await c.row()).toMatchObject({ cancelAtPeriodEnd: false, status: 'active' });

    await c.post('/app/billing/cancel', {});
    await creem.deliver();
    // A cancelled plan gets no renewal grace: it ends with its period, even before Creem says so.
    await c.periodEndsIn(-60_000);
    expect((await c.ent()).plan.id).toBe('free');
    creem.end(sub.id, 'subscription.canceled');
    await creem.deliver();
    expect(await c.row()).toMatchObject({ status: 'canceled' });
    expect((await c.ent()).plan.id).toBe('free');
  });

  it('ends the plan after a full refund, as the refund policy says, but not after a partial one', async () => {
    const c = await customer();
    const sub = await c.buy('pro');
    creem.refund(sub.id, 300);
    await creem.deliver();
    expect((await c.ent()).plan.id).toBe('pro');
    expect(creem.calls.some((call) => call.path === `/subscriptions/${sub.id}/cancel`)).toBe(false);

    // Creem cannot cancel right now: the event fails and its redelivery finishes the job.
    creem.refund(sub.id);
    creem.failNext = { suffix: '/cancel', status: 503 };
    const [first] = await creem.deliver();
    expect(first!.status).toBe(500);
    expect((await c.ent()).plan.id).toBe('pro');
    expect(await creem.post(first!.body)).toBe(200);
    expect(creem.calls.at(-1)).toMatchObject({
      path: `/subscriptions/${sub.id}/cancel`,
      body: { mode: 'immediate' },
    });
    expect(await c.row()).toMatchObject({ status: 'canceled' });
    expect((await c.ent()).plan.id).toBe('free');
    const [refund] = await hub.services.db
      .select()
      .from(billingEvents)
      .where(and(eq(billingEvents.workspaceId, c.workspace.id), eq(billingEvents.type, 'refund.created')))
      .orderBy(billingEvents.createdAt)
      .offset(1);
    expect(refund).toMatchObject({ outcome: 'applied', detail: 'refunded in full: plan ended' });
    // Creem's own "canceled" webhook confirms it.
    expect((await creem.deliver()).map((e) => e.status)).toEqual([200]);
    expect((await c.ent()).plan.id).toBe('free');
    // The customer can buy again later.
    await c.buy('personal');
    expect((await c.ent()).plan.id).toBe('personal');
  });

  it('accepts only Creem’s signature, applies each event once and ignores old ones resent', async () => {
    const c = await customer();
    const sub = await c.buy('personal');
    const update = creem.event('subscription.update', creem.subscriptionObject(creem.get(sub.id)));
    // Unsigned, signed with another secret, or changed after signing: refused.
    const unsigned = await fetch(`${hub.baseUrl}/billing/webhook/creem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: update.body,
    });
    expect(unsigned.status).toBe(400);
    expect(await creem.post(update.body, hmacHex('whsec_other', update.body))).toBe(400);
    const tampered = update.body.replace('prod_personal_month', 'prod_pro_year');
    expect(await creem.post(tampered, hmacHex(SECRET, update.body))).toBe(400);
    expect((await c.ent()).plan.id).toBe('personal');

    // A redelivery of the same event changes nothing.
    expect(await creem.post(update.body)).toBe(200);
    expect(await creem.post(update.body)).toBe(200);
    expect((await c.events()).filter((e) => e.eventId === update.id)).toHaveLength(1);

    // Events the hub does not use are acknowledged.
    expect(await creem.post(creem.event('credits.granted', { id: 'cred_1' }).body)).toBe(200);

    // The subscription ends; then someone resends the old "paid" event from the Creem dashboard
    // (new id, new time, old subscription): the plan must not come back.
    const paid = [...creem.sent].find(
      ([, e]) => e.type === 'subscription.paid' && (e.object as { id: string }).id === sub.id,
    )![0];
    creem.end(sub.id, 'subscription.canceled');
    await creem.deliver();
    expect((await c.ent()).plan.id).toBe('free');
    expect(await creem.resend(paid)).toBe(200);
    expect((await c.ent()).plan.id).toBe('free');
    expect(await c.row()).toMatchObject({ status: 'canceled' });
  });

  it('runs a team on the payer’s Creem plan and moves it back to Free when the plan ends', async () => {
    const c = await customer();
    const team = await hub.services.teams.create(
      { id: c.user.id, name: c.user.name, email: c.user.email },
      `Team ${seq}`,
    );
    const sub = await c.buy('pro');
    expect(await hub.services.entitlements.entitlements(team.id)).toMatchObject({
      plan: { id: 'pro' },
      payerId: c.workspace.id,
    });
    creem.refund(sub.id);
    await creem.deliver();
    expect((await hub.services.entitlements.entitlements(team.id)).plan.id).toBe('free');
    // Buying from inside the team is refused: plans are personal.
    await expect(
      hub.services.billing.checkout({
        workspaceId: team.id,
        userId: c.user.id,
        email: c.user.email,
        planId: 'pro',
        interval: 'month',
        successUrl: hub.baseUrl,
        cancelUrl: hub.baseUrl,
      }),
    ).rejects.toMatchObject({ code: 'team_no_plan' });
  });
});
