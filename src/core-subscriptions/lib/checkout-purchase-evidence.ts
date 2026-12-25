import { subscriptionCheckoutReceiptDigest } from './checkout-payment-link';
import { subscriptionCheckoutPaymentLinks as links } from './checkout-payment-link-record';
import { packLedgerMatches } from './pack-ledger-evidence';
import { readCommittedPurchase } from './purchase-evidence';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import type { PurchaseCheckoutSelection } from '@/core-payments/types/purchase-analytics';
import {
  saasSubscriptionCheckouts as checkouts,
  saasSubscriptionPaymentGrants as grants,
  saasTokenPackReceipts as packs,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind as Kind,
  CheckoutPaymentStatus as Payment,
  SubscriptionCheckoutStatus as Status,
} from '@/core-subscriptions/types/checkout';
import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import type { DrizzleDBOrTx } from '@/server/db';
import { member } from '@/server/db/schema/organization';

assertServerRuntime();

const scopeSchema = z
  .object({
    checkoutId: z.string().uuid(),
    checkoutKind: z.enum([Kind.SUBSCRIPTION, Kind.TOKEN_PACK, 'store_order']),
    userId: z.string().uuid(),
    organizationId: z.string().uuid(),
  })
  .strict();

/** Borrowed transaction only. Resolve the charge from native linkage, never from a client ID or current subscription term. */
export async function readCorrelatedCheckoutPurchase(
  tx: DrizzleDBOrTx,
  raw: PurchaseCheckoutSelection
) {
  const scope = scopeSchema.safeParse(raw);
  if (!scope.success)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid checkout purchase scope',
    });
  const input = scope.data;
  if (input.checkoutKind === 'store_order') return null;
  const [checkout] = await tx
    .select({
      id: checkouts.id,
      providerId: checkouts.providerId,
      expectedAllowance: checkouts.expectedAllowance,
      allowanceCredited: checkouts.allowanceCredited,
      planId: checkouts.planId,
      interval: checkouts.interval,
    })
    .from(checkouts)
    .innerJoin(
      member,
      and(
        eq(member.organizationId, checkouts.organizationId),
        eq(member.userId, input.userId)
      )
    )
    .where(
      and(
        eq(checkouts.id, input.checkoutId),
        eq(checkouts.kind, input.checkoutKind),
        eq(checkouts.userId, input.userId),
        eq(checkouts.organizationId, input.organizationId),
        eq(checkouts.status, Status.FULFILLED),
        eq(checkouts.paymentStatus, Payment.ACCEPTED),
        userWritableCondition(input.userId)
      )
    )
    .limit(1)
    .for('share');
  if (
    !checkout ||
    (checkout.expectedAllowance > 0 && !checkout.allowanceCredited)
  )
    return null;
  let paymentId: string;
  if (input.checkoutKind === Kind.SUBSCRIPTION) {
    const [linked] = await tx
      .select({
        receiptSha256: links.receiptSha256,
        currentSha256: subscriptionCheckoutReceiptDigest(),
        grant: grants,
      })
      .from(links)
      .innerJoin(grants, eq(grants.id, links.paymentGrantId))
      .where(
        and(
          eq(links.checkoutId, checkout.id),
          eq(links.organizationId, input.organizationId),
          eq(links.providerId, checkout.providerId)
        )
      )
      .limit(1)
      .for('share');
    if (!linked) return null;
    if (
      linked.receiptSha256 !== linked.currentSha256 ||
      linked.grant.planId !== checkout.planId ||
      linked.grant.interval !== checkout.interval
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Stored checkout payment evidence changed',
      });
    paymentId = linked.grant.id;
  } else {
    const [pack] = await tx
      .select({ id: packs.id })
      .from(packs)
      .where(
        and(
          eq(packs.checkoutId, checkout.id),
          eq(packs.userId, input.userId),
          eq(packs.organizationId, input.organizationId),
          eq(packs.providerId, checkout.providerId)
        )
      )
      .limit(1)
      .for('share');
    if (!pack) return null;
    paymentId = pack.id;
  }
  const evidence = await readCommittedPurchase(tx, {
    kind: input.checkoutKind,
    paymentId,
    organizationId: input.organizationId,
    providerId: checkout.providerId,
  });
  if (!evidence || evidence.state !== 'settled') return null;
  return { ...evidence, checkoutId: checkout.id, userId: input.userId };
}

/** Full pack refund only. This evidence is never acceptable for a new purchase. */
export async function readCorrelatedPackRefund(
  tx: DrizzleDBOrTx,
  raw: PurchaseCheckoutSelection
) {
  const scope = scopeSchema.parse(raw);
  if (scope.checkoutKind !== Kind.TOKEN_PACK) return null;
  const [row] = await tx
    .select({ pack: packs })
    .from(checkouts)
    .innerJoin(
      member,
      and(
        eq(member.organizationId, checkouts.organizationId),
        eq(member.userId, checkouts.userId)
      )
    )
    .innerJoin(
      packs,
      and(
        eq(packs.checkoutId, checkouts.id),
        eq(packs.organizationId, checkouts.organizationId),
        eq(packs.userId, checkouts.userId),
        eq(packs.providerId, checkouts.providerId)
      )
    )
    .where(
      and(
        eq(checkouts.id, scope.checkoutId),
        eq(checkouts.userId, scope.userId),
        eq(checkouts.organizationId, scope.organizationId),
        eq(checkouts.kind, Kind.TOKEN_PACK),
        eq(checkouts.status, Status.REFUNDED),
        eq(checkouts.paymentStatus, Payment.REFUNDED),
        userWritableCondition(scope.userId)
      )
    )
    .limit(1)
    .for('share');
  const pack = row?.pack;
  if (!pack?.refundedAt || !(await packLedgerMatches(tx, pack))) return null;
  const proof = await readCommittedPurchase(tx, {
    kind: Kind.TOKEN_PACK,
    paymentId: pack.id,
    organizationId: pack.organizationId,
    providerId: pack.providerId,
  });
  if (proof?.state !== 'refunded') return null;
  return {
    ...proof,
    checkoutId: scope.checkoutId,
    userId: scope.userId,
    refundedAt: pack.refundedAt,
  };
}
