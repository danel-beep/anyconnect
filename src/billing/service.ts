import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { billingEvents, subscriptions, workspaces } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import type { Logger } from '../logger.js';
import type { CaptureError, ErrorContext } from '../ops/errors.js';
import { type BillingConfig, PAID_PLANS, priceKey } from './config.js';
import type { EntitlementService, SubscriptionRow } from './entitlements.js';
import { findPlan } from './plans.js';
import {
  type BillingInterval,
  type BillingProvider,
  BillingProviderError,
  type SubscriptionChange,
} from './provider.js';
import { isPaidByProvider, LIVE_STATUSES } from './subscription-state.js';

export type BillingEventRow = typeof billingEvents.$inferSelect;

/** What starting a purchase led to. */
export type CheckoutOutcome =
  /** Send the user to the provider's hosted checkout. */
  | { kind: 'redirect'; url: string }
  /** The workspace already pays at the provider: its subscription was moved to the new plan. */
  | { kind: 'changed'; planId: string };

/** Why buying is not possible right now (shown on the billing page and to the AI). */
export class BillingError extends AppError {
  constructor(code: string, message: string, status = 400) {
    super(status, code, message);
  }
}

/** A webhook changed a workspace's subscription (notices and referrals subscribe). */
export interface BillingListener {
  subscriptionChanged(change: {
    workspaceId: string;
    before: SubscriptionRow | undefined;
    after: SubscriptionRow;
  }): Promise<void>;
  /**
   * A payment of the workspace's subscription was refunded in full (the plan ends, see
   * `endRefunded`). Told once per refund event, whether the plan was still running or not, so
   * whatever the payment earned (an invite reward) can be taken back.
   */
  refunded?(change: { workspaceId: string; externalId: string }): Promise<void>;
}

const LIVE = LIVE_STATUSES;

/**
 * Payments, independent of the provider: which price a plan has, starting a checkout or a plan
 * change, the billing portal, cancelling, and applying provider webhooks to the workspace's plan
 * (through `EntitlementService.setPlan`). Every webhook event is recorded once in `billing_events`,
 * so retries and duplicates change nothing, and an older event never overwrites a newer state.
 */
export class BillingService {
  private readonly listeners: BillingListener[] = [];

  constructor(
    private readonly deps: {
      db: Db;
      entitlements: EntitlementService;
      config: BillingConfig;
      /** Undefined = payments off. */
      provider: BillingProvider | undefined;
      logger: Logger;
      /** Unexpected failures: an event we could not apply, a provider key that stopped working. */
      capture?: CaptureError;
    },
  ) {}

  listen(listener: BillingListener): void {
    this.listeners.push(listener);
  }

  get provider(): BillingProvider | undefined {
    return this.deps.provider;
  }

  get enabled(): boolean {
    return this.deps.provider !== undefined;
  }

  /** Whether a plan can be bought for an interval right now (payments on and a price set). */
  canBuy(planId: string, interval: BillingInterval): boolean {
    return this.enabled && this.deps.config.prices.has(priceKey(planId, interval));
  }

  /** The plan and interval of a provider price (prices are configured per plan and interval). */
  planForPrice(priceId: string | null): { planId: string; interval: BillingInterval } | undefined {
    if (!priceId) return undefined;
    for (const [key, value] of this.deps.config.prices) {
      if (value !== priceId) continue;
      const [planId, interval] = key.split(':') as [string, BillingInterval];
      return { planId, interval };
    }
    return undefined;
  }

  /** The workspace's subscription when it is managed by the active provider and still charged. */
  liveSubscription(sub: SubscriptionRow | undefined): SubscriptionRow | undefined {
    const provider = this.deps.provider;
    if (!provider || !sub || sub.provider !== provider.id || !sub.externalId) return undefined;
    return LIVE.has(sub.status) ? sub : undefined;
  }

  /** True when the plan is paid through any provider and still charged (admins must not overwrite it). */
  static isPaidByProvider(sub: SubscriptionRow | undefined): boolean {
    return isPaidByProvider(sub);
  }

  // --- Buying and managing ----------------------------------------------------------

  async checkout(input: {
    workspaceId: string;
    userId: string;
    email: string;
    planId: string;
    interval: BillingInterval;
    successUrl: string;
    cancelUrl: string;
  }): Promise<CheckoutOutcome> {
    const provider = this.requireProvider();
    const plan = findPlan(input.planId);
    if (!plan || !PAID_PLANS.includes(plan)) {
      throw new BillingError('unknown_plan', `"${input.planId}" is not a plan that can be bought`);
    }
    const [workspace] = await this.deps.db
      .select({ kind: workspaces.kind })
      .from(workspaces)
      .where(eq(workspaces.id, input.workspaceId))
      .limit(1);
    if (workspace?.kind === 'team') {
      // Plans belong to people: a team runs on its payer's (see `billing/payers.ts`).
      throw new BillingError(
        'team_no_plan',
        'A team has no plan of its own: it runs on the plan of whoever pays for it. Buy a plan for yourself, then pay for the team with it.',
      );
    }
    // One of the plan's price: no plan is sold per unit (the provider seam still carries a quantity).
    const quantity = 1;
    const priceId = this.deps.config.prices.get(priceKey(plan.id, input.interval));
    if (!priceId) {
      throw new BillingError(
        'plan_unavailable',
        `The ${plan.id} plan cannot be bought ${input.interval === 'year' ? 'yearly' : 'monthly'} yet`,
      );
    }
    const sub = await this.deps.entitlements.subscription(input.workspaceId);
    const current = this.deps.entitlements.planFor(sub);
    if (!current.public) {
      // The owner's unlimited plan or a partner plan set by an admin: buying would only downgrade.
      throw new BillingError('special_plan', `This workspace is on the special ${current.id} plan`, 409);
    }
    const live = this.liveSubscription(sub);
    if (live) {
      if (live.planId === plan.id && live.interval === input.interval && live.quantity === quantity) {
        throw new BillingError('same_plan', `The workspace is already on the ${plan.id} plan`, 409);
      }
      await this.call(() => provider.changeSubscription(this.ref(live), { priceId, quantity }));
      this.deps.logger.info(
        {
          workspaceId: input.workspaceId,
          from: live.planId,
          to: plan.id,
          quantity,
          provider: provider.id,
        },
        'billing: plan change requested',
      );
      return { kind: 'changed', planId: plan.id };
    }
    if (BillingService.isPaidByProvider(sub)) {
      // Paid through a provider that is no longer active (e.g. moved from Paddle to Stripe).
      throw new BillingError(
        'other_provider',
        'This workspace pays through another payment provider; cancel that subscription first',
        409,
      );
    }
    const customerId = sub?.provider === provider.id ? sub.customerId : null;
    const { url } = await this.call(() =>
      provider.checkout({ ...input, planId: plan.id, priceId, quantity, customerId }),
    );
    return { kind: 'redirect', url };
  }

  /** The provider's page to update the card, download invoices or cancel. */
  async portal(workspaceId: string, returnUrl: string): Promise<{ url: string }> {
    const provider = this.requireProvider();
    const sub = await this.deps.entitlements.subscription(workspaceId);
    if (!sub || sub.provider !== provider.id || !sub.externalId) {
      throw new BillingError('no_subscription', 'This workspace has no paid subscription', 404);
    }
    return this.call(() => provider.portal({ subscription: this.ref(sub), returnUrl }));
  }

  /** Cancels at the end of the paid period (`false` takes the cancellation back). */
  async setCancelAtPeriodEnd(workspaceId: string, cancel: boolean): Promise<SubscriptionRow> {
    const provider = this.requireProvider();
    const sub = this.liveSubscription(await this.deps.entitlements.subscription(workspaceId));
    if (!sub) throw new BillingError('no_subscription', 'This workspace has no paid subscription', 404);
    if (sub.cancelAtPeriodEnd !== cancel) {
      await this.call(() => provider.setCancelAtPeriodEnd(this.ref(sub), cancel));
      // Show the change right away; the provider's webhook confirms it (and wins if it differs).
      await this.deps.db
        .update(subscriptions)
        .set({ cancelAtPeriodEnd: cancel, updatedAt: new Date() })
        .where(eq(subscriptions.workspaceId, workspaceId));
    }
    return { ...sub, cancelAtPeriodEnd: cancel };
  }

  /**
   * Before a workspace is deleted with its owner: a subscription that is still charged must not
   * outlive the account, because nobody could sign in to cancel it. Its renewal is cancelled at the
   * provider (the paid period simply runs out). Throws when that fails, so the deletion stops
   * instead of leaving a charge behind; a subscription already set to end needs nothing.
   */
  async cancelForDeletion(workspaceId: string): Promise<void> {
    const sub = await this.deps.entitlements.subscription(workspaceId);
    if (!BillingService.isPaidByProvider(sub) || sub!.cancelAtPeriodEnd) return;
    const notCancelled = (status: number) =>
      new BillingError(
        'subscription_not_cancelled',
        'The paid plan could not be cancelled, so nothing was deleted. Try again in a few minutes, or cancel the plan first.',
        status,
      );
    const live = this.liveSubscription(sub);
    // Paid through a provider this hub no longer runs: only support can stop it.
    if (!live) throw notCancelled(409);
    try {
      await this.setCancelAtPeriodEnd(workspaceId, true);
    } catch (error) {
      if (error instanceof BillingError) throw notCancelled(error.status);
      throw error;
    }
    this.deps.logger.info({ workspaceId }, 'billing: renewal cancelled before deletion');
  }

  // --- Webhooks ----------------------------------------------------------------------

  /** Verifies and applies a webhook call. Returns the HTTP status for the provider. */
  async handleWebhook(providerId: string, body: string, headers: Headers): Promise<number> {
    const provider = this.deps.provider;
    if (!provider || provider.id !== providerId) return 404;
    const result = await provider.parseWebhook({ body, headers });
    if (!result.ok) {
      this.deps.logger.warn({ provider: providerId, reason: result.reason }, 'billing: webhook rejected');
      return 400;
    }
    for (const change of result.changes) {
      // A failure makes the provider retry the whole call; applied events are skipped then.
      if ((await this.apply(provider.id, change)) === 'failed') return 500;
    }
    return 200;
  }

  /** Applies one normalized event once. */
  async apply(
    providerId: string,
    change: SubscriptionChange,
  ): Promise<'applied' | 'ignored' | 'failed' | 'duplicate'> {
    const [claimed] = await this.deps.db
      .insert(billingEvents)
      .values({
        provider: providerId,
        eventId: change.eventId,
        type: change.type,
        externalId: change.externalId,
        status: change.status,
        outcome: 'processing',
        occurredAt: change.occurredAt,
      })
      .onConflictDoUpdate({
        target: [billingEvents.provider, billingEvents.eventId],
        set: { outcome: 'processing' },
        // Only a failed attempt is retried; anything else is a duplicate delivery.
        setWhere: sql`${billingEvents.outcome} = 'failed'`,
      })
      .returning({ eventId: billingEvents.eventId });
    if (!claimed) return 'duplicate';

    let outcome: 'applied' | 'ignored' | 'failed';
    let detail: string | null = null;
    let workspaceId: string | null = null;
    let planId: string | null = null;
    try {
      const decision = await this.decide(providerId, change);
      workspaceId = decision.workspaceId ?? null;
      planId = decision.planId ?? null;
      if (decision.ignore) {
        outcome = 'ignored';
        detail = decision.ignore;
      } else {
        const before = await this.deps.entitlements.subscription(decision.workspaceId!);
        const after = await this.deps.entitlements.setProviderPlan(decision.workspaceId!, decision.planId!, {
          provider: providerId,
          externalId: change.externalId,
          customerId: change.customerId,
          status: change.status,
          periodEnd: change.periodEnd,
          interval: decision.interval ?? null,
          cancelAtPeriodEnd: change.cancelAtPeriodEnd,
          providerUpdatedAt: change.occurredAt,
          quantity: decision.quantity ?? 1,
        });
        if (after) {
          outcome = 'applied';
          await this.notify({ workspaceId: decision.workspaceId!, before, after });
        } else {
          // A newer state of the subscription was written meanwhile (two deliveries raced).
          outcome = 'ignored';
          detail = 'older than the current state';
        }
      }
      // A refund matters even when the state it carries is not news (an old event, the same state).
      if (change.refund === 'full' && workspaceId) {
        if (await this.endRefunded(providerId, workspaceId, change)) {
          outcome = 'applied';
          detail = 'refunded in full: plan ended';
        }
        await this.refunded(providerId, workspaceId, change);
      }
    } catch (error) {
      outcome = 'failed';
      detail = (error as Error).message.slice(0, 300);
      this.failed(
        error,
        { provider: providerId, step: 'event', eventId: change.eventId },
        'billing: event failed',
      );
    }
    await this.deps.db
      .update(billingEvents)
      .set({ outcome, detail, workspaceId, planId })
      .where(and(eq(billingEvents.provider, providerId), eq(billingEvents.eventId, change.eventId)));
    if (outcome !== 'failed') {
      this.deps.logger.info(
        {
          provider: providerId,
          type: change.type,
          workspaceId,
          planId,
          status: change.status,
          outcome,
          detail,
        },
        'billing: event',
      );
    }
    return outcome;
  }

  /**
   * The refund policy: after a payment is refunded in full the subscription is cancelled and the
   * workspace moves to the free plan. The provider ends the subscription now (no more charges); a
   * failure fails the event, so the provider's redelivery tries again. False when there is nothing
   * to end (already ended, or the refund is about another subscription).
   */
  private async endRefunded(
    providerId: string,
    workspaceId: string,
    change: SubscriptionChange,
  ): Promise<boolean> {
    const provider = this.deps.provider;
    const before = await this.deps.entitlements.subscription(workspaceId);
    if (
      !provider ||
      provider.id !== providerId ||
      before?.provider !== providerId ||
      before.externalId !== change.externalId ||
      !LIVE.has(before.status)
    ) {
      return false;
    }
    await provider.cancelNow(this.ref(before));
    // Ended at once; the provider's own "canceled" webhook confirms it (it may have come already).
    const [after] = await this.deps.db
      .update(subscriptions)
      .set({ status: 'canceled', cancelAtPeriodEnd: false, updatedAt: new Date() })
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.externalId, change.externalId),
          inArray(subscriptions.status, [...LIVE] as SubscriptionRow['status'][]),
        ),
      )
      .returning();
    if (after) await this.notify({ workspaceId, before, after });
    this.deps.logger.info({ workspaceId, provider: providerId }, 'billing: refunded in full, plan ended');
    return true;
  }

  /** Tells listeners about a full refund of the workspace's own subscription (not an unrelated one). */
  private async refunded(providerId: string, workspaceId: string, change: SubscriptionChange): Promise<void> {
    const current = await this.deps.entitlements.subscription(workspaceId);
    if (current?.provider !== providerId || current.externalId !== change.externalId) return;
    for (const listener of this.listeners) {
      try {
        await listener.refunded?.({ workspaceId, externalId: change.externalId });
      } catch (err) {
        this.failed(err, { step: 'listener' }, 'billing: listener failed');
      }
    }
  }

  /** Listeners never fail the event: the plan change is already applied. */
  private async notify(change: Parameters<BillingListener['subscriptionChanged']>[0]): Promise<void> {
    for (const listener of this.listeners) {
      try {
        await listener.subscriptionChanged(change);
      } catch (err) {
        this.failed(err, { step: 'listener' }, 'billing: listener failed');
      }
    }
  }

  /** True when the provider charges this subscription (active, trialing or past due). */
  static isLive(sub: SubscriptionRow | undefined): boolean {
    return Boolean(sub && LIVE.has(sub.status));
  }

  private async decide(
    providerId: string,
    change: SubscriptionChange,
  ): Promise<{
    workspaceId?: string;
    planId?: string;
    interval?: BillingInterval;
    quantity?: number;
    ignore?: string;
  }> {
    const workspaceId = await this.resolveWorkspace(providerId, change);
    if (!workspaceId) return { ignore: 'unknown workspace' };
    const sub = await this.deps.entitlements.subscription(workspaceId);
    const sameSubscription = sub?.provider === providerId && sub.externalId === change.externalId;
    // An event without a quantity keeps the quantity the subscription had.
    const quantity = change.quantity ?? (sameSubscription ? sub.quantity : 1);
    if (sameSubscription && sub.providerUpdatedAt && change.occurredAt < sub.providerUpdatedAt) {
      return { workspaceId, ignore: 'older than the current state' };
    }
    if (!sameSubscription && sub && LIVE.has(sub.status) && sub.externalId && !LIVE.has(change.status)) {
      // The end of an old subscription must not cancel the one that replaced it.
      return { workspaceId, ignore: 'another subscription is active' };
    }
    if (!sameSubscription && sub && !findPlan(sub.planId)?.public && !BillingService.isPaidByProvider(sub)) {
      return { workspaceId, ignore: `workspace is on the special ${sub.planId} plan` };
    }
    const priced = this.planForPrice(change.priceId);
    if (priced) return { workspaceId, planId: priced.planId, interval: priced.interval, quantity };
    // An ended subscription keeps its last plan in the row (it no longer applies).
    if (!LIVE.has(change.status) && sameSubscription) {
      return {
        workspaceId,
        planId: sub.planId,
        quantity,
        ...(sub.interval ? { interval: sub.interval } : {}),
      };
    }
    return { workspaceId, ignore: `unknown price ${change.priceId ?? '(none)'}` };
  }

  private async resolveWorkspace(
    providerId: string,
    change: SubscriptionChange,
  ): Promise<string | undefined> {
    if (change.workspaceId) {
      const [row] = await this.deps.db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, change.workspaceId))
        .limit(1);
      if (row) return row.id;
    }
    const [row] = await this.deps.db
      .select({ workspaceId: subscriptions.workspaceId })
      .from(subscriptions)
      .where(and(eq(subscriptions.provider, providerId), eq(subscriptions.externalId, change.externalId)))
      .limit(1);
    return row?.workspaceId;
  }

  /** Recent webhook events (admin panel), optionally of one workspace. */
  async recentEvents(opts: { workspaceId?: string; limit?: number } = {}): Promise<BillingEventRow[]> {
    return this.deps.db
      .select()
      .from(billingEvents)
      .where(opts.workspaceId ? eq(billingEvents.workspaceId, opts.workspaceId) : undefined)
      .orderBy(desc(billingEvents.createdAt))
      .limit(opts.limit ?? 20);
  }

  // --- Helpers -----------------------------------------------------------------------

  private requireProvider(): BillingProvider {
    if (!this.deps.provider) {
      throw new BillingError('payments_off', 'Payments are not available yet', 503);
    }
    return this.deps.provider;
  }

  private ref(sub: SubscriptionRow) {
    return { externalId: sub.externalId!, customerId: sub.customerId };
  }

  /** Goes to error tracking when the process has it, else to the log. */
  private failed(error: unknown, context: ErrorContext, message: string): void {
    if (this.deps.capture) this.deps.capture(error, context);
    else this.deps.logger.error({ err: error, ...context }, message);
  }

  /** Provider calls: their own messages are logged, the user sees a plain one. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      const provider = this.deps.provider?.id;
      // The provider refusing a request or being down is its answer, logged; a rejected key (401)
      // or anything that is not a provider answer is ours to fix, and tracked.
      if (error instanceof BillingProviderError && error.status !== 401) {
        this.deps.logger.warn({ provider, err: error }, 'billing: provider call failed');
      } else {
        this.failed(
          error,
          { ...(provider ? { provider } : {}), step: 'provider' },
          'billing: provider call failed',
        );
      }
      if (
        error instanceof BillingProviderError &&
        error.status &&
        error.status < 500 &&
        error.status !== 401
      ) {
        throw new BillingError('provider_refused', 'The payment provider refused the request', 502);
      }
      throw new BillingError(
        'provider_unavailable',
        'The payment provider is not responding; try again shortly',
        502,
      );
    }
  }
}
