import {
  type DiscountBillingInterval,
  defaultDiscount,
  hasIntervalDiscountScope,
  planWideDiscounts,
  scopedDiscountForInterval,
} from './discount-scope';
import { TRPCError } from '@trpc/server';
import {
  and,
  count,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';

import { DiscountType } from '@/core-payments/types/payment';
import type {
  DiscountDefinition,
  DiscountValidationResult,
} from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import {
  saasDiscountCodes,
  saasDiscountUsages,
  saasSubscriptionCheckouts,
} from '@/core-subscriptions/schema/subscriptions';
import { CheckoutPaymentStatus } from '@/core-subscriptions/types/checkout';
import { createLogger } from '@/core/lib/infra/logger';
import { type DbClient, type DrizzleDBOrTx, db } from '@/server/db';

const logger = createLogger('discount-service');

/**
 * Validate a discount code for a given user and plan.
 */
export async function validateCode(
  code: string,
  userId: string,
  planId: string,
  priceCents?: number,
  interval?: DiscountBillingInterval,
  client: DbClient = db,
  /** An own checkout that the next one closes. Its hold on the code does not count. */
  replacedCheckoutId?: string
): Promise<DiscountValidationResult> {
  const [discountCode] = await client
    .select()
    .from(saasDiscountCodes)
    .where(eq(saasDiscountCodes.code, code.toUpperCase()))
    .limit(1);

  if (!discountCode) {
    return { valid: false, message: 'Invalid discount code' };
  }

  if (!discountCode.isActive) {
    return { valid: false, message: 'This discount code is no longer active' };
  }

  // Check date window
  const now = new Date();
  if (discountCode.validFrom && now < discountCode.validFrom) {
    return { valid: false, message: 'This discount code is not yet active' };
  }
  if (discountCode.validUntil && now > discountCode.validUntil) {
    return { valid: false, message: 'This discount code has expired' };
  }

  // Check global usage cap
  if (
    discountCode.maxUses !== null &&
    discountCode.currentUses >= discountCode.maxUses
  ) {
    return {
      valid: false,
      message: 'This discount code has reached its usage limit',
    };
  }

  const discount = resolveDiscount(discountCode, planId, interval);
  if (!discount)
    return {
      valid: false,
      message: 'This discount code is not available for this billing interval',
    };

  // Check per-user usage cap
  if (
    await hasReachedUserLimit(
      client,
      discountCode,
      userId,
      now,
      replacedCheckoutId
    )
  ) {
    return {
      valid: false,
      message: 'You have already used this discount code',
    };
  }

  const finalPriceCents =
    priceCents !== undefined
      ? calculateFinalPrice(priceCents, discount)
      : undefined;

  if (
    priceCents !== undefined &&
    (finalPriceCents === undefined ||
      !Number.isSafeInteger(finalPriceCents) ||
      finalPriceCents < 0 ||
      finalPriceCents > priceCents)
  )
    return {
      valid: false,
      message: 'This discount code is not available for this price',
    };
  return {
    valid: true,
    discountId: discountCode.id,
    discount,
    finalPriceCents,
  };
}

async function hasReachedUserLimit(
  client: DbClient,
  code: typeof saasDiscountCodes.$inferSelect,
  userId: string,
  now: Date,
  replacedCheckoutId?: string
) {
  const countedUsage = hasIntervalDiscountScope(code.planSpecificDiscounts)
    ? or(
        isNotNull(saasDiscountUsages.usedAt),
        and(
          isNull(saasDiscountUsages.removedAt),
          notExists(boundCheckout(client, CheckoutPaymentStatus.FAILED)),
          or(
            exists(boundCheckout(client)),
            isNull(saasDiscountUsages.expiresAt),
            gt(saasDiscountUsages.expiresAt, now)
          )
        )
      )
    : or(
        isNotNull(saasDiscountUsages.usedAt),
        and(
          isNull(saasDiscountUsages.removedAt),
          notExists(boundCheckout(client, CheckoutPaymentStatus.FAILED))
        )
      );
  const userUsages = await client
    .select({ id: saasDiscountUsages.id })
    .from(saasDiscountUsages)
    .where(
      and(
        eq(saasDiscountUsages.userId, userId),
        eq(saasDiscountUsages.discountCodeId, code.id),
        countedUsage,
        replacedCheckoutId
          ? or(
              isNotNull(saasDiscountUsages.usedAt),
              notExists(
                client
                  .select({ id: saasSubscriptionCheckouts.id })
                  .from(saasSubscriptionCheckouts)
                  .where(
                    and(
                      eq(
                        saasSubscriptionCheckouts.discountUsageId,
                        saasDiscountUsages.id
                      ),
                      eq(saasSubscriptionCheckouts.id, replacedCheckoutId)
                    )
                  )
              )
            )
          : undefined
      )
    )
    .limit(code.maxUsesPerUser + 1);
  return userUsages.length >= code.maxUsesPerUser;
}

function boundCheckout(client: DbClient, payment?: CheckoutPaymentStatus) {
  return client
    .select({ id: saasSubscriptionCheckouts.id })
    .from(saasSubscriptionCheckouts)
    .where(
      and(
        eq(saasSubscriptionCheckouts.discountUsageId, saasDiscountUsages.id),
        payment
          ? eq(saasSubscriptionCheckouts.paymentStatus, payment)
          : undefined
      )
    );
}

/**
 * Resolve the discount definition for a specific plan, falling back to global.
 */
function resolveDiscount(
  discountCode: typeof saasDiscountCodes.$inferSelect,
  planId: string,
  interval?: DiscountBillingInterval
): DiscountDefinition | undefined {
  if (hasIntervalDiscountScope(discountCode.planSpecificDiscounts)) {
    return scopedDiscountForInterval(
      discountCode.planSpecificDiscounts,
      planId,
      interval
    );
  }
  if (discountCode.planSpecificDiscounts !== null) {
    const overrides = planWideDiscounts.safeParse(
      discountCode.planSpecificDiscounts
    );
    if (!overrides.success) return;
    if (Object.hasOwn(overrides.data, planId)) return overrides.data[planId];
  }
  return defaultDiscount(discountCode);
}

/**
 * Calculate the final price after applying a discount.
 */
export function calculateFinalPrice(
  priceCents: number,
  discount: DiscountDefinition
): number {
  switch (discount.type) {
    case DiscountType.PERCENTAGE:
      return Math.round(priceCents * (1 - (discount.value ?? 0) / 100));
    case DiscountType.FIXED_PRICE:
      return discount.value ?? priceCents;
    case DiscountType.TRIAL:
      return discount.trialPriceCents ?? 0;
    case DiscountType.FREE_TRIAL:
      return 0;
    default:
      return priceCents;
  }
}

/**
 * Apply a discount code for a user. Idempotent: max 1 active discount per user.
 * Returns the usage record ID.
 */
export async function applyDiscount(
  code: string,
  userId: string,
  planId: string,
  interval?: DiscountBillingInterval,
  expectedDiscount?: DiscountDefinition,
  tx?: DrizzleDBOrTx
) {
  const apply = (client: DrizzleDBOrTx) =>
    writeDiscountUsage(
      client,
      { code, userId, planId, interval, expectedDiscount },
      false
    );
  const { checkoutBound: _checkoutBound, ...result } = tx
    ? await apply(tx)
    : await db.transaction(apply, { isolationLevel: 'read committed' });
  if (!tx) logger.info('Discount applied', { userId, planId });
  return result;
}

/** Borrow the transaction that will bind this usage to a durable checkout before provider I/O. */
export async function applyDiscountInCheckout(
  tx: DrizzleDBOrTx,
  input: {
    code: string;
    userId: string;
    planId: string;
    interval?: DiscountBillingInterval;
    expectedDiscount?: DiscountDefinition;
    expectedDiscountId?: string;
    expectedDiscountPriceCents?: number;
  }
) {
  return writeDiscountUsage(tx, input, true);
}

async function writeDiscountUsage(
  tx: DrizzleDBOrTx,
  input: {
    code: string;
    userId: string;
    planId: string;
    interval?: DiscountBillingInterval;
    expectedDiscount?: DiscountDefinition;
    expectedDiscountId?: string;
    expectedDiscountPriceCents?: number;
  },
  reserveCheckout: boolean
) {
  const { code, userId, planId, interval, expectedDiscount } = input;
  const [discountCode] = await tx
    .select()
    .from(saasDiscountCodes)
    .where(eq(saasDiscountCodes.code, code.toUpperCase()))
    .limit(1)
    .for(reserveCheckout ? 'no key update' : 'share');

  if (
    !discountCode ||
    (input.expectedDiscountId !== undefined &&
      input.expectedDiscountId !== discountCode.id)
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid discount code',
    });
  const discount = resolveDiscount(discountCode, planId, interval);
  if (
    !discount ||
    (expectedDiscount && !isDeepStrictEqual(discount, expectedDiscount))
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'This discount code is not available for this billing interval',
    });
  }
  const authorize = getSubscriptionsDeps().authorizeDiscountUse;
  if (
    authorize &&
    !(await authorize(tx, {
      id: discountCode.id,
      code: discountCode.code,
      userId,
      planId,
      interval,
      checkout: reserveCheckout,
      expectedDiscountId: input.expectedDiscountId,
      expectedDiscountPriceCents: input.expectedDiscountPriceCents,
    }))
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'This discount code is not available for this purchase',
    });
  const scoped = hasIntervalDiscountScope(discountCode.planSpecificDiscounts);
  // A quote can go stale before checkout applies it. Serialize applications for this owner.
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('indigo-scoped-discount-user-v1'), hashtext(${userId}))`
  );
  const now = new Date();
  if (
    !discountCode.isActive ||
    (discountCode.validFrom && now < discountCode.validFrom) ||
    (discountCode.validUntil && now > discountCode.validUntil) ||
    (discountCode.maxUses !== null &&
      discountCode.currentUses >= discountCode.maxUses)
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'This discount code is no longer available',
    });
  }
  if (await hasReachedUserLimit(tx, discountCode, userId, now)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'You have already used this discount code',
    });
  }
  if (reserveCheckout && discountCode.maxUses !== null) {
    const remaining = discountCode.maxUses - discountCode.currentUses;
    const [pending] = await tx
      .select({ total: count() })
      .from(saasDiscountUsages)
      .innerJoin(
        saasSubscriptionCheckouts,
        eq(saasSubscriptionCheckouts.discountUsageId, saasDiscountUsages.id)
      )
      .where(
        and(
          eq(saasDiscountUsages.discountCodeId, discountCode.id),
          isNull(saasDiscountUsages.usedAt),
          ne(
            saasSubscriptionCheckouts.paymentStatus,
            CheckoutPaymentStatus.FAILED
          )
        )
      )
      .limit(1);
    if (!pending || pending.total >= remaining) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'This discount code has reached its usage limit',
      });
    }
  }

  await removeDiscount(userId, tx);
  const expiresAt = discountCode.timeLimitHours
    ? new Date(Date.now() + discountCode.timeLimitHours * 60 * 60 * 1000)
    : null;
  const [usage] = await tx
    .insert(saasDiscountUsages)
    .values({
      userId,
      discountCodeId: discountCode.id,
      planId,
      expiresAt,
    })
    .returning({ id: saasDiscountUsages.id });
  if (!usage)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Discount application could not be saved',
    });
  const firstCharge =
    discount.type === DiscountType.FIXED_PRICE
      ? discount.value
      : discount.type === DiscountType.TRIAL
        ? discount.trialPriceCents
        : undefined;
  return {
    usageId: usage.id,
    discountCodeId: discountCode.id,
    discount,
    checkoutBound: reserveCheckout,
    ...(reserveCheckout &&
      scoped &&
      firstCharge !== undefined &&
      firstCharge > 0 && { firstChargeAmountCents: firstCharge }),
  };
}

/**
 * Mark a discount usage as finalized (payment completed).
 * Claims the use and increments the global counter in one transaction.
 */
export async function finalizeUsage(
  usageId: string,
  transactionId: string,
  checkoutId?: string
): Promise<void> {
  await db.transaction(
    (tx) => finalizeDiscountUsage(tx, usageId, transactionId, checkoutId),
    { isolationLevel: 'read committed' }
  );
}

export async function finalizeDiscountUsage(
  tx: DrizzleDBOrTx,
  usageId: string,
  transactionId: string,
  checkoutId?: string
): Promise<void> {
  const [usage] = await tx
    .select({ discountCodeId: saasDiscountUsages.discountCodeId })
    .from(saasDiscountUsages)
    .where(
      and(eq(saasDiscountUsages.id, usageId), isNull(saasDiscountUsages.usedAt))
    )
    .limit(1);
  if (!usage) return;

  // Application and code deletion also lock the code before modifying usage rows.
  const [code] = await tx
    .select({ id: saasDiscountCodes.id })
    .from(saasDiscountCodes)
    .where(eq(saasDiscountCodes.id, usage.discountCodeId))
    .limit(1)
    .for('no key update');
  if (!code) return;

  const [checkout] = await tx
    .select({
      id: saasSubscriptionCheckouts.id,
      payment: saasSubscriptionCheckouts.paymentStatus,
    })
    .from(saasSubscriptionCheckouts)
    .where(eq(saasSubscriptionCheckouts.discountUsageId, usageId))
    .limit(1);
  if (
    checkout &&
    (checkout.id !== checkoutId ||
      checkout.payment === CheckoutPaymentStatus.FAILED)
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Discount settlement does not match its checkout',
    });
  }
  if (checkout && checkout.payment !== CheckoutPaymentStatus.ACCEPTED) return;

  const now = new Date();
  const [claimed] = await tx
    .update(saasDiscountUsages)
    .set({ usedAt: now, transactionId })
    .where(
      and(
        eq(saasDiscountUsages.id, usageId),
        eq(saasDiscountUsages.discountCodeId, code.id),
        isNull(saasDiscountUsages.usedAt)
      )
    )
    .returning({ id: saasDiscountUsages.id });
  if (!claimed) return;

  const [incremented] = await tx
    .update(saasDiscountCodes)
    .set({
      currentUses: sql`${saasDiscountCodes.currentUses} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(saasDiscountCodes.id, code.id),
        sql`(${saasDiscountCodes.maxUses} IS NULL OR ${saasDiscountCodes.currentUses} < ${saasDiscountCodes.maxUses})`
      )
    )
    .returning({ id: saasDiscountCodes.id });
  if (!incremented)
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'Discount settlement exceeds available capacity and requires review.',
    });
}

/**
 * Remove the active discount for a user.
 */
export async function removeDiscount(
  userId: string,
  tx: DbClient = db
): Promise<void> {
  await tx
    .update(saasDiscountUsages)
    .set({ removedAt: new Date() })
    .where(
      and(
        eq(saasDiscountUsages.userId, userId),
        isNull(saasDiscountUsages.removedAt),
        isNull(saasDiscountUsages.usedAt),
        notExists(boundCheckout(tx))
      )
    );
}

/**
 * Get the currently active (applied but not used/removed/expired) discount for a user.
 */
export async function getActiveDiscount(userId: string, client: DbClient = db) {
  const [usage] = await client
    .select({
      usageId: saasDiscountUsages.id,
      discountCodeId: saasDiscountUsages.discountCodeId,
      planId: saasDiscountUsages.planId,
      appliedAt: saasDiscountUsages.appliedAt,
      expiresAt: saasDiscountUsages.expiresAt,
      code: saasDiscountCodes.code,
      discountType: saasDiscountCodes.discountType,
      discountValue: saasDiscountCodes.discountValue,
      trialDays: saasDiscountCodes.trialDays,
      trialPriceCents: saasDiscountCodes.trialPriceCents,
      planSpecificDiscounts: saasDiscountCodes.planSpecificDiscounts,
    })
    .from(saasDiscountUsages)
    .innerJoin(
      saasDiscountCodes,
      eq(saasDiscountUsages.discountCodeId, saasDiscountCodes.id)
    )
    .where(
      and(
        eq(saasDiscountUsages.userId, userId),
        isNull(saasDiscountUsages.removedAt),
        isNull(saasDiscountUsages.usedAt),
        notExists(boundCheckout(client))
      )
    )
    .limit(1);

  if (!usage || hasIntervalDiscountScope(usage.planSpecificDiscounts))
    return null;

  // Check if expired
  if (usage.expiresAt && new Date() > usage.expiresAt) {
    await client
      .update(saasDiscountUsages)
      .set({ removedAt: new Date() })
      .where(
        and(
          eq(saasDiscountUsages.id, usage.usageId),
          eq(saasDiscountUsages.userId, userId),
          isNull(saasDiscountUsages.removedAt),
          isNull(saasDiscountUsages.usedAt),
          notExists(boundCheckout(client))
        )
      );
    return null;
  }

  const { planSpecificDiscounts: _planSpecificDiscounts, ...active } = usage;
  return active;
}
