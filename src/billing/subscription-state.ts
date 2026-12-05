import type { subscriptions } from '../db/schema.js';

type Subscription = Pick<
  typeof subscriptions.$inferSelect,
  'provider' | 'externalId' | 'status' | 'currentPeriodEnd' | 'cancelAtPeriodEnd'
>;

/** Statuses in which the provider still charges the customer (and the plan is in force). */
export const LIVE_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing', 'past_due']);

/**
 * How long a subscription paid through a provider keeps its plan after the paid period ends while
 * the provider has not reported how the renewal went. The renewal webhook can come late (Creem
 * retries for up to a day), and a failed renewal stays `past_due` while the provider retries the
 * card; some providers (Creem) keep the old period end until a payment succeeds. Past this window
 * the plan ends even if the final webhook never arrives.
 */
export const RENEWAL_GRACE_DAYS = 14;

const DAY_MS = 86_400_000;

/** True when the plan is paid through a provider and still charged (admins must not overwrite it). */
export function isPaidByProvider(sub: Subscription | undefined): boolean {
  return Boolean(sub && sub.provider !== 'manual' && sub.externalId && LIVE_STATUSES.has(sub.status));
}

/**
 * Until when a subscription gives its plan: the end of the paid period, plus the renewal grace for
 * one that a provider is expected to renew. A cancelled renewal, a gifted month or a plan an admin
 * set for some days ends exactly at the period end. Null: no end.
 */
export function inForceUntil(sub: Subscription): Date | null {
  if (!sub.currentPeriodEnd) return null;
  const renews = isPaidByProvider(sub) && !sub.cancelAtPeriodEnd;
  return renews
    ? new Date(sub.currentPeriodEnd.getTime() + RENEWAL_GRACE_DAYS * DAY_MS)
    : sub.currentPeriodEnd;
}
