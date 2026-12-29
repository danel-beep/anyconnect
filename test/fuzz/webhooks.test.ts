import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CreemProvider } from '../../src/billing/providers/creem.js';
import { PaddleProvider } from '../../src/billing/providers/paddle.js';
import { hexEqual, hmacHex, parseSignatureHeader } from '../../src/billing/providers/signature.js';
import { StripeProvider } from '../../src/billing/providers/stripe.js';
import { check, hostileJson, tokens } from './fuzz.js';

/**
 * Payment webhooks: an unsigned or forged call is refused, and a correctly signed one with a body
 * of any shape is turned into changes or refused — never thrown (a throw is a 500, retried by the
 * provider for days).
 */

const NOW = new Date('2026-12-29T00:00:00Z');
const ts = Math.floor(NOW.getTime() / 1000);
const secret = 'whsec_fuzz';

const providers = {
  stripe: {
    make: () => new StripeProvider({ secretKey: 'sk_test_1', webhookSecret: secret, now: () => NOW }),
    signed: (body: string) =>
      new Headers({ 'stripe-signature': `t=${ts},v1=${hmacHex(secret, `${ts}.${body}`)}` }),
    shape: (object: unknown, type: string) => ({
      id: 'evt',
      type: `customer.subscription.${type}`,
      created: ts,
      data: { object },
    }),
  },
  paddle: {
    make: () =>
      new PaddleProvider({
        apiKey: 'k',
        clientToken: 't',
        webhookSecret: secret,
        sandbox: true,
        publicUrl: 'https://hub.example',
        now: () => NOW,
      }),
    signed: (body: string) =>
      new Headers({ 'paddle-signature': `ts=${ts};h1=${hmacHex(secret, `${ts}:${body}`)}` }),
    shape: (data: unknown, type: string) => ({
      event_id: 'e',
      event_type: `subscription.${type}`,
      occurred_at: NOW.toISOString(),
      data,
    }),
  },
  creem: {
    make: () => new CreemProvider({ apiKey: 'creem_test_k', webhookSecret: secret }),
    signed: (body: string) => new Headers({ 'creem-signature': hmacHex(secret, body) }),
    shape: (object: unknown, type: string) => ({
      id: 'e',
      eventType: `subscription.${type}`,
      created_at: NOW.getTime(),
      object,
    }),
  },
};

const subscription = fc.record(
  {
    id: hostileJson,
    status: fc.oneof(
      fc.constantFrom('active', 'trialing', 'past_due', 'canceled', 'paused', 'unpaid'),
      hostileJson,
    ),
    customer: hostileJson,
    customer_id: hostileJson,
    items: hostileJson,
    custom_data: hostileJson,
    metadata: hostileJson,
    current_period_end: hostileJson,
    product: hostileJson,
  },
  { requiredKeys: [] },
);

describe('fuzz: payment webhooks', () => {
  for (const [name, p] of Object.entries(providers)) {
    it(`${name}: a signed body of any shape is parsed or refused, never thrown`, async () => {
      const provider = p.make();
      const body = fc.oneof(
        fc.string(),
        hostileJson.map((v) => JSON.stringify(v) ?? 'null'),
        fc
          .tuple(subscription, fc.constantFrom('created', 'updated', 'canceled', 'active', 'paused'))
          .map(([s, type]) => JSON.stringify(p.shape(s, type))),
      );
      await check(300, body, async (raw) => {
        const result = await provider.parseWebhook({ body: raw, headers: p.signed(raw) });
        expect(typeof result.ok).toBe('boolean');
        if (result.ok) {
          for (const change of result.changes) expect(typeof change).toBe('object');
        }
      });
    });

    it(`${name}: any header that is not the signature is refused`, async () => {
      const provider = p.make();
      // HTTP headers carry bytes: what a client can send at all.
      const header = tokens(['t=', 'v1=', 'ts=', 'h1=', ',', ';', '=', String(ts), 'ab', 'zz', ' '], 20).map(
        (v) => v.replace(/[^\x20-\x7e]/g, ''),
      );
      await check(300, fc.string(), header, async (raw, value) => {
        const headers = new Headers();
        for (const key of ['stripe-signature', 'paddle-signature', 'creem-signature'])
          headers.set(key, value);
        const result = await provider.parseWebhook({ body: raw, headers });
        expect(result.ok).toBe(false);
      });
    });
  }

  it('signature headers and hex comparison take any text', async () => {
    await check(
      500,
      fc.string(),
      fc.constantFrom(';', ',') as fc.Arbitrary<';' | ','>,
      fc.string(),
      (header, sep, other) => {
        const parts = parseSignatureHeader(header, sep);
        for (const [key, values] of parts) {
          expect(key.length).toBeGreaterThan(0);
          expect(values.length).toBeGreaterThan(0);
        }
        expect(hexEqual(header, other)).toBe(
          header.length > 0 &&
            /^(?:[0-9a-f]{2})+$/i.test(header) &&
            header.toLowerCase() === other.toLowerCase(),
        );
      },
    );
  });
});
