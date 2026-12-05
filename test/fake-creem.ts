import { randomBytes } from 'node:crypto';
import { hmacHex } from '../src/billing/providers/signature.js';

/**
 * A pretend Creem (https://docs.creem.io) for end-to-end payment tests: its REST API (checkouts,
 * upgrade, cancel, resume, customer portal) as the hub's `billingFetch`, and its webhooks, signed
 * like Creem's (`creem-signature`: HMAC-SHA256 of the raw body) and shaped like the samples in
 * Creem's webhook docs. Like the real one it answers the API first and sends the webhooks after:
 * call `deliver()` to send what is waiting.
 */

const DAY = 86_400_000;
export const CREEM_HOST = 'https://creem.test';

export interface FakeCreemSubscription {
  id: string;
  productId: string;
  customerId: string;
  status: 'active' | 'scheduled_cancel' | 'past_due' | 'unpaid' | 'canceled' | 'expired';
  periodStart: Date;
  periodEnd: Date;
  canceledAt: Date | null;
  updatedAt: Date;
  metadata: Record<string, unknown>;
}

interface Checkout {
  id: string;
  productId: string;
  metadata: Record<string, unknown>;
  customerId: string | null;
  email: string | null;
}

export interface SentEvent {
  id: string;
  body: string;
  status: number;
}

export class FakeCreem {
  /** Every API call the hub made: method, path, JSON body. */
  readonly calls: { method: string; path: string; body: any }[] = [];
  readonly subs = new Map<string, FakeCreemSubscription>();
  private readonly checkouts = new Map<string, Checkout>();
  private readonly outbox: { type: string; object: unknown }[] = [];
  /** Events as sent, by id (a dashboard resend copies one). */
  readonly sent = new Map<string, { type: string; object: unknown }>();
  /** Answer the next API calls to this path suffix with an error (e.g. `/cancel`). */
  failNext: { suffix: string; status: number } | undefined;
  /** Creem's clock for `updated_at`: every change moves it forward. */
  private clock = Date.now();

  constructor(
    private readonly opts: {
      secret: string;
      /** The hub's webhook URL. */
      webhookUrl: () => string;
      /** Price of each product in cents (for refunds). */
      prices: Record<string, number>;
    },
  ) {}

  /** The hub's `billingFetch`. */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname.replace(/^\/v1/, '');
    this.calls.push({ method, path, body });
    if (this.failNext && path.endsWith(this.failNext.suffix)) {
      const { status } = this.failNext;
      this.failNext = undefined;
      return Response.json({ error: 'Bad Request', message: ['simulated failure'] }, { status });
    }
    if (method === 'POST' && path === '/checkouts') {
      const id = `ch_${randomBytes(6).toString('hex')}`;
      this.checkouts.set(id, {
        id,
        productId: body.product_id,
        metadata: body.metadata ?? {},
        customerId: body.customer?.id ?? null,
        email: body.customer?.email ?? null,
      });
      return Response.json({ id, checkout_url: `${CREEM_HOST}/checkout/${id}` });
    }
    if (method === 'POST' && path === '/customers/billing') {
      return Response.json({ customer_portal_link: `${CREEM_HOST}/portal/${body.customer_id}` });
    }
    const match = /^\/subscriptions\/([^/]+)\/(upgrade|cancel|resume)$/.exec(path);
    const sub = match ? this.subs.get(decodeURIComponent(match[1]!)) : undefined;
    if (!match || !sub) return Response.json({ error: 'Not Found' }, { status: 404 });
    if (match[2] === 'upgrade') {
      sub.productId = body.product_id;
      this.touch(sub);
      this.queue('subscription.update', sub);
    } else if (match[2] === 'cancel' && body?.mode === 'immediate') {
      sub.status = 'canceled';
      sub.canceledAt = this.touch(sub);
      this.queue('subscription.canceled', sub);
    } else if (match[2] === 'cancel') {
      sub.status = 'scheduled_cancel';
      this.touch(sub);
      this.queue('subscription.scheduled_cancel', sub);
    } else {
      sub.status = 'active';
      this.touch(sub);
      this.queue('subscription.active', sub);
    }
    return Response.json(this.subscriptionObject(sub));
  };

  /** The customer pays on the checkout page: Creem sends its three events at once. */
  async pay(checkoutUrl: string): Promise<{ sub: FakeCreemSubscription; statuses: number[] }> {
    const checkout = this.checkouts.get(checkoutUrl.split('/').at(-1)!);
    if (!checkout) throw new Error(`unknown checkout ${checkoutUrl}`);
    const now = new Date(this.tick());
    const sub: FakeCreemSubscription = {
      id: `sub_${randomBytes(6).toString('hex')}`,
      productId: checkout.productId,
      customerId: checkout.customerId ?? `cust_${randomBytes(6).toString('hex')}`,
      status: 'active',
      periodStart: now,
      periodEnd: new Date(now.getTime() + this.days(checkout.productId) * DAY),
      canceledAt: null,
      updatedAt: now,
      metadata: checkout.metadata,
    };
    this.subs.set(sub.id, sub);
    const events = [
      this.event('checkout.completed', {
        id: checkout.id,
        object: 'checkout',
        product: this.product(sub.productId),
        customer: { id: sub.customerId, email: checkout.email },
        subscription: this.subscriptionObject(sub),
        units: 1,
        status: 'completed',
        metadata: checkout.metadata,
        mode: 'test',
      }),
      this.event('subscription.active', this.subscriptionObject(sub)),
      this.event('subscription.paid', this.subscriptionObject(sub)),
    ];
    const statuses = await Promise.all(events.map((e) => this.post(e.body)));
    return { sub, statuses };
  }

  /** The next period is paid. */
  renew(id: string): void {
    const sub = this.get(id);
    sub.status = 'active';
    sub.periodStart = sub.periodEnd;
    sub.periodEnd = new Date(sub.periodEnd.getTime() + this.days(sub.productId) * DAY);
    this.touch(sub);
    this.queue('subscription.paid', sub);
  }

  /** A renewal charge fails; Creem keeps the old period and retries. */
  failRenewal(id: string, status: 'past_due' | 'unpaid'): void {
    const sub = this.get(id);
    sub.status = status;
    this.touch(sub);
    this.queue(`subscription.${status}`, sub);
  }

  /** The paid period ran out: retries gave up, or a scheduled cancellation took effect. */
  end(id: string, how: 'subscription.canceled' | 'subscription.expired'): void {
    const sub = this.get(id);
    sub.status = how === 'subscription.canceled' ? 'canceled' : 'expired';
    sub.canceledAt = this.touch(sub);
    this.queue(how, sub);
  }

  /** The merchant refunds the last payment in the Creem dashboard (`amount` in cents). */
  refund(id: string, amount?: number): void {
    const sub = this.get(id);
    const paid = this.opts.prices[sub.productId] ?? 0;
    const refunded = amount ?? paid;
    this.queue('refund.created', {
      id: `ref_${randomBytes(6).toString('hex')}`,
      object: 'refund',
      status: 'succeeded',
      refund_amount: refunded,
      refund_currency: 'USD',
      reason: 'requested_by_customer',
      transaction: {
        id: `tran_${randomBytes(6).toString('hex')}`,
        object: 'transaction',
        amount: paid,
        amount_paid: paid,
        refunded_amount: refunded,
        status: refunded >= paid ? 'refunded' : 'partially_refunded',
        created_at: sub.periodStart.getTime(),
      },
      subscription: { ...this.subscriptionObject(sub), product: sub.productId, customer: sub.customerId },
      customer: { id: sub.customerId },
      created_at: Date.now(),
      mode: 'test',
    });
  }

  /** Sends the waiting webhooks, in order. */
  async deliver(): Promise<SentEvent[]> {
    const out: SentEvent[] = [];
    while (this.outbox.length) {
      const next = this.outbox.shift()!;
      const event = this.event(next.type, next.object);
      out.push({ id: event.id, body: event.body, status: await this.post(event.body) });
    }
    return out;
  }

  /** "Resend" in the Creem dashboard: the same object under a new event id and time. */
  async resend(eventId: string): Promise<number> {
    const event = this.sent.get(eventId);
    if (!event) throw new Error(`unknown event ${eventId}`);
    return this.post(this.event(event.type, event.object).body);
  }

  /** Posts a body signed with Creem's secret (or another one). */
  async post(body: string, signature = hmacHex(this.opts.secret, body)): Promise<number> {
    const res = await fetch(this.opts.webhookUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'creem-signature': signature },
      body,
    });
    return res.status;
  }

  event(type: string, object: unknown): { id: string; body: string } {
    const id = `evt_${randomBytes(8).toString('hex')}`;
    this.sent.set(id, { type, object });
    return { id, body: JSON.stringify({ id, eventType: type, created_at: Date.now(), object }) };
  }

  get(id: string): FakeCreemSubscription {
    const sub = this.subs.get(id);
    if (!sub) throw new Error(`unknown subscription ${id}`);
    return sub;
  }

  subscriptionObject(sub: FakeCreemSubscription) {
    return {
      id: sub.id,
      object: 'subscription',
      product: this.product(sub.productId),
      customer: { id: sub.customerId, object: 'customer', email: 'buyer@example.com' },
      items: [{ id: `sitem_${sub.id}`, product_id: sub.productId, units: 1 }],
      collection_method: 'charge_automatically',
      status: sub.status,
      current_period_start_date: sub.periodStart.toISOString(),
      current_period_end_date: sub.periodEnd.toISOString(),
      canceled_at: sub.canceledAt?.toISOString() ?? null,
      created_at: sub.periodStart.toISOString(),
      updated_at: sub.updatedAt.toISOString(),
      metadata: sub.metadata,
      mode: 'test',
    };
  }

  private product(id: string) {
    return {
      id,
      object: 'product',
      price: this.opts.prices[id] ?? 0,
      currency: 'USD',
      billing_type: 'recurring',
      billing_period: this.days(id) > 31 ? 'every-year' : 'every-month',
    };
  }

  private days(productId: string): number {
    return productId.endsWith('_year') ? 365 : 30;
  }

  private queue(type: string, sub: FakeCreemSubscription | Record<string, unknown>): void {
    const object = 'productId' in sub ? this.subscriptionObject(sub as FakeCreemSubscription) : sub;
    this.outbox.push({ type, object });
  }

  private tick(): number {
    this.clock = Math.max(this.clock + 1000, Date.now());
    return this.clock;
  }

  private touch(sub: FakeCreemSubscription): Date {
    sub.updatedAt = new Date(this.tick());
    return sub.updatedAt;
  }
}
