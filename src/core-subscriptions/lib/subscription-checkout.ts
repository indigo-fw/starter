import { bindCheckoutReference, processorReference } from './checkout-callback';
import { configuredProvider, hostedDestination } from './checkout-provider';
import { verifyCheckoutSession } from './checkout-session';
import { isBillingInterval } from './plan-interval';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';

import type {
  BillingInterval,
  CheckoutResult,
  DiscountDefinition,
  WebhookEvent,
} from '@/core-payments/types/payment';
import type { CheckoutAnalyticsOrigin } from '@/core-payments/types/purchase-analytics';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { assertCheckoutAllowed } from '@/core-subscriptions/lib/account-policy';
import {
  getBillingConfig,
  getTokenPack,
} from '@/core-subscriptions/lib/billing-config';
import { packDiscountScope } from '@/core-subscriptions/lib/discount-quote';
import { applyDiscountInCheckout } from '@/core-subscriptions/lib/discount-service';
import { findSubscriptionPeriodPaymentGrant } from '@/core-subscriptions/lib/payment-grant-evidence';
import { getPlanIntervalPrice } from '@/core-subscriptions/lib/plan-interval';
import {
  assertNoOpenRenewal,
  lockMembershipCheckout,
} from '@/core-subscriptions/lib/replaceable-membership';
import { getEntitlementSubscription } from '@/core-subscriptions/lib/subscription-access';
import { hasCurrentSubscriptionTokenGrant } from '@/core-subscriptions/lib/token-grants';
import { getTokenBalanceRecord } from '@/core-subscriptions/lib/token-service';
import {
  saasSubscriptionCheckouts,
  saasSubscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind as Kind,
  CheckoutPaymentStatus as Payment,
  SubscriptionCheckoutStatus as Status,
} from '@/core-subscriptions/types/checkout';
import { isDuplicateKeyError } from '@/core/crud/drizzle-utils';
import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { checkoutCurrency, paymentCurrency } from '@/core/lib/payment-currency';
import { type DrizzleDBOrTx, db } from '@/server/db';

const unresolved = [Status.CREATING, Status.PENDING, Status.REVIEW];
export function resumableCheckout(
  row: typeof saasSubscriptionCheckouts.$inferSelect,
  actor?: string
) {
  if (
    !actor ||
    row.userId !== actor ||
    row.status !== Status.PENDING ||
    row.paymentStatus !== Payment.UNKNOWN ||
    row.processedAt ||
    row.allowanceCredited ||
    row.subscriptionId ||
    !hostedDestination(row.checkoutUrl)
  )
    return false;
  const mode = getBillingConfig().mode;
  try {
    if (
      row.kind === Kind.SUBSCRIPTION &&
      mode !== 'tokens' &&
      isBillingInterval(row.interval)
    )
      configuredProvider(row.providerId, 'checkout', row.interval);
    else if (row.kind === Kind.TOKEN_PACK && mode !== 'subscription')
      configuredProvider(row.providerId, 'pack');
    else return false;
    return true;
  } catch (error) {
    if (
      error instanceof TRPCError &&
      ['BAD_REQUEST', 'PRECONDITION_FAILED'].includes(error.code)
    )
      return false;
    throw error;
  }
}
export async function readSubscriptionCheckout(orgId: string, actor?: string) {
  const [row] = await db
    .select()
    .from(saasSubscriptionCheckouts)
    .where(eq(saasSubscriptionCheckouts.organizationId, orgId))
    .orderBy(
      desc(saasSubscriptionCheckouts.createdAt),
      desc(saasSubscriptionCheckouts.id)
    )
    .limit(1);
  if (!row) return null;
  const balance = await getTokenBalanceRecord(orgId);
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    paymentStatus: row.paymentStatus,
    waiting: unresolved.includes(row.status as Status),
    allowanceCredited: row.allowanceCredited,
    expectedAllowance: row.expectedAllowance,
    tokenBalance: (balance?.balance ?? 0) + (balance?.planBalance ?? 0),
    checkoutUrl: null,
    canResume: resumableCheckout(row, actor),
    processedAt: row.processedAt,
  };
}

type CheckoutAccount = {
  /** Browser procedures pass their authenticated session. Trusted internal callers have no browser. */
  browserSessionId?: string;
  analyticsOrigin?: CheckoutAnalyticsOrigin;
  organizationId: string;
  userId: string;
  providerId: string;
};
type ReviewedPlan = {
  priceCents: number;
  currency: string;
  recurring: boolean;
  allowance: number;
  providerPrice?: string;
};
type Reservation = CheckoutAccount & {
  reviewedPlan?: ReviewedPlan;
  kind: Kind;
  planId: string | null;
  interval: BillingInterval | null;
  packId: string | null;
  amountCents: number | null;
  currency: string | null;
  expectedAllowance: number;
};
type AppliedDiscount = Awaited<ReturnType<typeof applyDiscountInCheckout>>;
type FirstCharge = { amountCents: number; currency: string };
type DiscountReservation = {
  applied?: AppliedDiscount;
  firstCharge?: FirstCharge;
  /** Price of a pack after a code. The reservation keeps it as the amount to be paid. */
  packAmountCents?: number;
  /** Tokens of the first term when the offer sells another amount than the plan. */
  allowance?: number;
};

export function assertReservedFirstCharge(
  row: { amountCents: number | null; currency: string | null },
  event: WebhookEvent
) {
  if (row.amountCents === null && row.currency === null) return;
  const receipt = event.paymentReceipt;
  if (
    event.checkoutPaymentStatus !== Payment.ACCEPTED ||
    !receipt ||
    !processorReference.safeParse(receipt.reference).success ||
    !(receipt.paidAt instanceof Date) ||
    !Number.isFinite(receipt.paidAt.getTime()) ||
    row.amountCents === null ||
    !Number.isInteger(row.amountCents) ||
    row.amountCents <= 0 ||
    row.currency === null ||
    !/^[a-z]{3}$/.test(row.currency) ||
    receipt.amountCents !== row.amountCents ||
    receipt.currency !== row.currency
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Processor payment differs from the reserved first-charge quote',
    });
}

export function createSubscriptionCheckout(
  params: CheckoutAccount & {
    planId: string;
    interval: BillingInterval;
    currency?: string;
    reviewedPlan?: ReviewedPlan;
  },
  create: (
    id: string,
    discount?: AppliedDiscount,
    firstCharge?: FirstCharge
  ) => Promise<CheckoutResult>,
  discount?: {
    code: string;
    expectedDiscount?: DiscountDefinition;
    expectedDiscountId?: string;
    expectedDiscountPriceCents?: number;
  }
) {
  const plan = getSubscriptionsDeps().getPlan(params.planId);
  return createBillingCheckout(
    {
      ...params,
      kind: Kind.SUBSCRIPTION,
      packId: null,
      amountCents: null,
      currency: null,
      expectedAllowance: plan?.monthlyTokens ?? 0,
    },
    create,
    discount &&
      (async (tx) => {
        const applied = await applyDiscountInCheckout(tx, {
          ...discount,
          userId: params.userId,
          planId: params.planId,
          interval: params.interval,
        });
        const amountCents = applied.firstChargeAmountCents;
        if (amountCents === undefined) return { applied };
        const regularPrice =
          plan && getPlanIntervalPrice(plan, params.interval);
        if (regularPrice === undefined || amountCents > regularPrice)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'First-charge offer exceeds the configured price or has no regular price',
          });
        return {
          applied,
          firstCharge: {
            amountCents,
            currency: checkoutCurrency(plan?.currency, params.currency),
          },
          allowance: applied.discount.trialTokens,
        };
      })
  );
}
export function createTokenPackCheckout(
  params: CheckoutAccount & {
    pack: { id: string; tokens: number; priceCents: number; currency?: string };
  },
  create: (id: string, discount?: AppliedDiscount) => Promise<CheckoutResult>,
  discount?: {
    code: string;
    expectedDiscount?: DiscountDefinition;
    expectedDiscountId?: string;
    priceCents: number;
  }
) {
  return createBillingCheckout(
    {
      organizationId: params.organizationId,
      userId: params.userId,
      providerId: params.providerId,
      kind: Kind.TOKEN_PACK,
      analyticsOrigin: params.analyticsOrigin,
      browserSessionId: params.browserSessionId,
      planId: null,
      interval: null,
      packId: params.pack.id,
      expectedAllowance: params.pack.tokens,
      amountCents: params.pack.priceCents,
      currency: paymentCurrency(params.pack.currency),
    },
    create,
    discount &&
      (async (tx) => ({
        applied: await applyDiscountInCheckout(tx, {
          code: discount.code,
          expectedDiscount: discount.expectedDiscount,
          expectedDiscountId: discount.expectedDiscountId,
          expectedDiscountPriceCents: discount.priceCents,
          userId: params.userId,
          planId: packDiscountScope(params.pack.id),
        }),
        packAmountCents: discount.priceCents,
      }))
  );
}

/** Synchronous final veto after potentially slow eligibility, discount and attribution writes. */
function verifyCurrentCheckout(params: Reservation) {
  const mode = getBillingConfig().mode;
  if (params.kind === Kind.TOKEN_PACK) {
    configuredProvider(params.providerId, 'pack');
    const current = params.packId && getTokenPack(params.packId);
    if (
      mode !== 'subscription' &&
      current &&
      current.priceCents === params.amountCents &&
      current.tokens === params.expectedAllowance &&
      paymentCurrency(current.currency) === params.currency
    )
      return;
  } else if (
    params.kind === Kind.SUBSCRIPTION &&
    params.interval &&
    params.planId
  ) {
    const method = configuredProvider(
      params.providerId,
      'checkout',
      params.interval
    );
    const current = getSubscriptionsDeps().getPlan(params.planId);
    const reviewed = params.reviewedPlan;
    if (
      mode !== 'tokens' &&
      current &&
      reviewed &&
      reviewed.allowance === params.expectedAllowance &&
      reviewed.allowance === (current.monthlyTokens ?? 0) &&
      reviewed.recurring === (method.supportsRecurring === true) &&
      reviewed.priceCents === getPlanIntervalPrice(current, params.interval) &&
      reviewed.currency === paymentCurrency(current.currency) &&
      reviewed.providerPrice ===
        current.providerPrices?.[params.providerId]?.[params.interval]
    )
      return;
  }
  throw new TRPCError({
    code: 'CONFLICT',
    message: 'Checkout terms changed. Refresh billing to continue.',
  });
}

/** One unresolved checkout per account across subscriptions and packs, before external effects. */
async function createBillingCheckout(
  params: Reservation,
  create: (
    id: string,
    discount?: AppliedDiscount,
    firstCharge?: FirstCharge
  ) => Promise<CheckoutResult>,
  reserveDiscount?: (tx: DrizzleDBOrTx) => Promise<DiscountReservation>
): Promise<CheckoutResult & { checkoutId: string }> {
  const id = crypto.randomUUID();
  const {
    analyticsOrigin,
    browserSessionId,
    reviewedPlan: _reviewedPlan,
    ...reservationFields
  } = params;
  let reservation: DiscountReservation;
  try {
    reservation = await withUserWrite(db, params.userId, async (tx) => {
      await lockMembershipCheckout(tx, params.organizationId);
      await assertCheckoutAllowed(params.organizationId, 'checkout', {
        kind: params.kind,
        userId: params.userId,
        tx,
      });
      if (browserSessionId !== undefined)
        await verifyCheckoutSession(
          tx,
          params.organizationId,
          params.userId,
          browserSessionId
        );
      const [pending] = await tx
        .select({ id: saasSubscriptionCheckouts.id })
        .from(saasSubscriptionCheckouts)
        .where(
          and(
            eq(saasSubscriptionCheckouts.organizationId, params.organizationId),
            inArray(saasSubscriptionCheckouts.status, unresolved)
          )
        )
        .limit(1);
      if (pending)
        throw new TRPCError({
          code: 'CONFLICT',
          message:
            'A checkout is already awaiting confirmation. Check billing before starting another payment.',
        });
      if (params.kind === Kind.SUBSCRIPTION)
        await assertNoOpenRenewal(tx, params.organizationId);
      const reserved = (await reserveDiscount?.(tx)) ?? {};
      await tx.insert(saasSubscriptionCheckouts).values({
        id,
        ...reservationFields,
        ...reserved.firstCharge,
        ...(reserved.packAmountCents !== undefined && {
          amountCents: reserved.packAmountCents,
        }),
        status: Status.CREATING,
        paymentStatus: Payment.UNKNOWN,
        expectedAllowance: reserved.allowance ?? params.expectedAllowance,
        discountUsageId: reserved.applied?.checkoutBound
          ? reserved.applied.usageId
          : null,
      });
      if (analyticsOrigin) {
        const recordOrigin =
          getSubscriptionsDeps().recordCheckoutAnalyticsOrigin;
        if (!recordOrigin)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Checkout analytics origin storage is not configured',
          });
        await recordOrigin(tx, {
          ...analyticsOrigin,
          checkoutId: id,
          checkoutKind: params.kind,
          userId: params.userId,
          organizationId: params.organizationId,
        });
      }
      if (browserSessionId !== undefined) verifyCurrentCheckout(params);
      return reserved;
    });
  } catch (error) {
    if (isDuplicateKeyError(error))
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'A checkout is already awaiting confirmation',
      });
    throw error;
  }
  try {
    const result = await create(
        id,
        reservation.applied,
        reservation.firstCharge
      ),
      destination = hostedDestination(result.url);
    if (result.providerId !== params.providerId || !destination)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Invalid provider checkout response',
      });
    const reference =
      result.transactionId === undefined
        ? null
        : processorReference.parse(result.transactionId);
    if (reservation.firstCharge && !reference)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'First-charge checkout reference is missing',
      });
    const awaiting = await withUserWrite(db, params.userId, async (tx) => {
      const [recorded] = await tx
        .update(saasSubscriptionCheckouts)
        .set({
          checkoutUrl: sql`CASE WHEN ${saasSubscriptionCheckouts.status}=${Status.CREATING} AND ${saasSubscriptionCheckouts.paymentStatus}=${Payment.UNKNOWN} THEN ${destination} ELSE NULL END`,
          ...(reference && { providerReference: reference }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(saasSubscriptionCheckouts.id, id),
            eq(saasSubscriptionCheckouts.userId, params.userId),
            eq(saasSubscriptionCheckouts.organizationId, params.organizationId),
            reference
              ? or(
                  isNull(saasSubscriptionCheckouts.providerReference),
                  eq(saasSubscriptionCheckouts.providerReference, reference)
                )
              : undefined
          )
        )
        .returning({ id: saasSubscriptionCheckouts.id });
      if (!recorded)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'First-charge checkout differs from the accepted processor reference',
        });
      // Persist the provider response even if the session changed after dispatch.
      // releaseCheckout separately rechecks authority before returning the URL.
      const [pending] = await tx
        .update(saasSubscriptionCheckouts)
        .set({ status: Status.PENDING, updatedAt: new Date() })
        .where(
          and(
            eq(saasSubscriptionCheckouts.id, id),
            eq(saasSubscriptionCheckouts.status, Status.CREATING)
          )
        )
        .returning({ url: saasSubscriptionCheckouts.checkoutUrl });
      return !!pending?.url;
    });
    // When the verified callback wins, show the current receipt instead of reopening the merchant.
    return {
      ...result,
      url: awaiting ? destination : '/account/billing',
      checkoutId: id,
    };
  } catch (error) {
    await db
      .update(saasSubscriptionCheckouts)
      .set({ status: Status.REVIEW, updatedAt: new Date() })
      .where(
        and(
          eq(saasSubscriptionCheckouts.id, id),
          inArray(saasSubscriptionCheckouts.status, [
            Status.CREATING,
            Status.PENDING,
          ]),
          eq(saasSubscriptionCheckouts.userId, params.userId),
          userWritableCondition(params.userId)
        )
      );
    throw error;
  }
}

/** Only called with provider-verified events; a return URL never invokes this. */
export async function observeSubscriptionCheckout(
  event: WebhookEvent,
  providerId: string
) {
  const raw = event.providerData?.metadata;
  const metadata =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : event.providerData;
  const id = metadata?.billingCheckoutId;
  if (id === undefined) return null;
  if (!z.string().uuid().safeParse(id).success)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid checkout identity',
    });
  const [row] = await db
    .select()
    .from(saasSubscriptionCheckouts)
    .where(
      and(
        eq(saasSubscriptionCheckouts.id, String(id)),
        eq(saasSubscriptionCheckouts.providerId, providerId),
        eq(saasSubscriptionCheckouts.organizationId, event.organizationId ?? '')
      )
    )
    .limit(1);
  if (
    !row ||
    row.kind !== Kind.SUBSCRIPTION ||
    event.planId !== row.planId ||
    (event.interval && event.interval !== row.interval) ||
    metadata?.userId !== row.userId ||
    (row.discountUsageId &&
      metadata?.discountUsageId !== undefined &&
      metadata.discountUsageId !== row.discountUsageId)
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Checkout event ownership or terms do not match',
    });
  let reference: string | undefined;
  if (event.type === 'subscription.activated') {
    assertReservedFirstCharge(row, event);
    if (row.amountCents !== null || row.currency !== null) {
      const parsed = processorReference.safeParse(
        event.providerCheckoutReference
      );
      if (!parsed.success)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Verified first-charge checkout reference is missing',
        });
      reference = parsed.data;
    }
  }
  const scope = {
    id: row.id,
    providerId: row.providerId,
    organizationId: row.organizationId,
    userId: row.userId,
    kind: Kind.SUBSCRIPTION as const,
  };
  if (event.type === 'payment.failed') {
    // Claim a failure once. Do not bind a stale reference to a completed trial
    // or change an accepted, credited or already processed purchase.
    if (
      event.checkoutPaymentStatus !== Payment.FAILED ||
      event.providerSubscriptionId
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Checkout failure requires separate settlement evidence',
      });
    const changed = await withUserWrite(db, row.userId, async (tx) => {
      const [failed] = await tx
        .update(saasSubscriptionCheckouts)
        .set({
          status: Status.FAILED,
          paymentStatus: Payment.FAILED,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(saasSubscriptionCheckouts.id, row.id),
            eq(saasSubscriptionCheckouts.userId, row.userId),
            eq(saasSubscriptionCheckouts.organizationId, row.organizationId),
            eq(saasSubscriptionCheckouts.providerId, row.providerId),
            eq(saasSubscriptionCheckouts.kind, Kind.SUBSCRIPTION),
            inArray(saasSubscriptionCheckouts.status, unresolved),
            eq(saasSubscriptionCheckouts.paymentStatus, Payment.UNKNOWN),
            isNull(saasSubscriptionCheckouts.processedAt),
            isNull(saasSubscriptionCheckouts.subscriptionId),
            eq(saasSubscriptionCheckouts.allowanceCredited, false)
          )
        )
        .returning({ id: saasSubscriptionCheckouts.id });
      if (!failed) return false;
      await bindCheckoutReference(scope, event.providerCheckoutReference, tx);
      return true;
    });
    if (!changed) return null;
  } else if (!reference && event.type === 'subscription.activated') {
    await bindCheckoutReference(scope, event.providerCheckoutReference);
  }
  if (event.checkoutPaymentStatus === Payment.ACCEPTED) {
    const [accepted] = await db
      .update(saasSubscriptionCheckouts)
      .set({
        paymentStatus: Payment.ACCEPTED,
        ...(reference && { providerReference: reference }),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(saasSubscriptionCheckouts.id, row.id),
          reference
            ? and(
                eq(saasSubscriptionCheckouts.userId, row.userId),
                userWritableCondition(row.userId),
                or(
                  isNull(saasSubscriptionCheckouts.providerReference),
                  eq(saasSubscriptionCheckouts.providerReference, reference)
                )
              )
            : undefined,
          row.discountUsageId
            ? inArray(saasSubscriptionCheckouts.paymentStatus, [
                Payment.UNKNOWN,
                Payment.ACCEPTED,
              ])
            : undefined
        )
      )
      .returning({ id: saasSubscriptionCheckouts.id });
    if (reference && !accepted)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'First-charge checkout requires processor reference or payment reconciliation',
      });
    if (row.discountUsageId && !accepted)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'A released discount checkout requires payment review',
      });
  }
  return {
    id: row.id,
    ownerId: row.userId,
    discountUsageId: row.discountUsageId,
    ...(reference && { firstChargeOwnerId: row.userId }),
  };
}

export async function finishSubscriptionCheckout(
  id: string | null,
  organizationId: string,
  subscriptionId: string
) {
  if (!id) return;
  const [row] = await db
    .select()
    .from(saasSubscriptionCheckouts)
    .where(
      and(
        eq(saasSubscriptionCheckouts.id, id),
        eq(saasSubscriptionCheckouts.organizationId, organizationId)
      )
    )
    .limit(1);
  if (!row)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Checkout state is unavailable',
    });
  const [sub] = await db
    .select()
    .from(saasSubscriptions)
    .where(
      and(
        eq(saasSubscriptions.id, subscriptionId),
        eq(saasSubscriptions.organizationId, organizationId),
        eq(saasSubscriptions.providerId, row.providerId)
      )
    )
    .limit(1);
  if (!sub)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Checkout subscription is unavailable',
    });
  const config = getBillingConfig(),
    policy = config.rollingTokenGrant;
  let credited = hasCurrentSubscriptionTokenGrant(sub);
  if (policy && policy.requirePaymentReceipt !== false) {
    credited = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(saasSubscriptions)
        .where(
          and(
            eq(saasSubscriptions.id, sub.id),
            eq(saasSubscriptions.organizationId, organizationId),
            eq(saasSubscriptions.providerId, row.providerId)
          )
        )
        .limit(1)
        .for('share');
      if (!current) return false;
      const receipt = await findSubscriptionPeriodPaymentGrant(tx, current);
      return receipt !== null && receipt.tokenAmount >= row.expectedAllowance;
    });
  }
  const requiresAllowance =
    row.expectedAllowance > 0 &&
    !(sub.status === 'trialing' && config.grantTokensDuringTrial === false);
  const entitlement = await getEntitlementSubscription(organizationId);
  const fulfilled =
    entitlement?.id === subscriptionId && (!requiresAllowance || credited);
  const [updated] = await db
    .update(saasSubscriptionCheckouts)
    .set({
      subscriptionId,
      allowanceCredited: credited,
      processedAt: new Date(),
      status: fulfilled ? Status.FULFILLED : Status.REVIEW,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(saasSubscriptionCheckouts.id, id),
        eq(saasSubscriptionCheckouts.organizationId, organizationId),
        ne(saasSubscriptionCheckouts.status, Status.FULFILLED)
      )
    )
    .returning({ id: saasSubscriptionCheckouts.id });
  if (updated) return fulfilled;
  // A paid callback may have confirmed the checkout while activation was reading the allowance.
  const [current] = await db
    .select({ id: saasSubscriptionCheckouts.id })
    .from(saasSubscriptionCheckouts)
    .where(
      and(
        eq(saasSubscriptionCheckouts.id, id),
        eq(saasSubscriptionCheckouts.organizationId, organizationId),
        eq(saasSubscriptionCheckouts.subscriptionId, subscriptionId),
        eq(saasSubscriptionCheckouts.status, Status.FULFILLED)
      )
    )
    .limit(1);
  return !!current;
}
