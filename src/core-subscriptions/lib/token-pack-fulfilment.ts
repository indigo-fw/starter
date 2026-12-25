import { bindCheckoutReference } from './checkout-callback';
import { recordCheckoutPaymentAmounts } from './checkout-payment-amounts';
import { finalizeUsage } from './discount-service';
import { TRPCError } from '@trpc/server';
import { and, eq, ne, sql } from 'drizzle-orm';
import { pgTable, uuid, varchar } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import type { WebhookEvent } from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { getTokenPack } from '@/core-subscriptions/lib/billing-config';
import {
  addTokens,
  broadcastTokenBalance,
  deductTokens,
} from '@/core-subscriptions/lib/token-service';
import {
  saasSubscriptionCheckouts as checkouts,
  saasTokenPackReceipts as receipts,
  saasTokenBalances,
  saasTokenTransactions,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind as Kind,
  CheckoutPaymentStatus as Payment,
  SubscriptionCheckoutStatus as Status,
} from '@/core-subscriptions/types/checkout';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { runHook } from '@/core/lib/module/module-hooks';
import { paymentCurrency } from '@/core/lib/payment-currency';
import { db } from '@/server/db';

const observations = pgTable('saas_pack_payment_observations', {
  checkoutId: uuid('checkout_id').primaryKey(),
  providerId: varchar('provider_id', { length: 50 }).notNull(),
  paymentReference: varchar('payment_reference', { length: 255 }).notNull(),
});

const metadataSchema = z.object({
  type: z.literal('token_pack'),
  orgId: z.string().uuid(),
  userId: z.string().uuid(),
  packId: z.string().min(1).max(50),
  billingCheckoutId: z.string().uuid().optional(),
});
const receiptSchema = z.object({
  reference: z.string().min(1).max(255),
  amountCents: z.number().int().min(1).max(2147483647),
  currency: z.string().regex(/^[a-z]{3}$/),
  paidAt: z.date(),
});
function invalid(message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}

export function parseTokenPackPayment(event: WebhookEvent, providerId: string) {
  const provider = z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,49}$/)
    .safeParse(providerId);
  const metadata = metadataSchema.safeParse(event.providerData?.metadata),
    receipt = receiptSchema.safeParse(event.paymentReceipt);
  if (!provider.success || !metadata.success || !receipt.success)
    invalid(
      'Token-pack payment requires owned metadata and stable verified payment evidence'
    );
  if (event.type !== 'payment.completed' && event.type !== 'payment.refunded')
    invalid('Unsupported token-pack payment event');
  if (
    event.organizationId !== undefined &&
    event.organizationId !== metadata.data.orgId
  )
    invalid('Token-pack payment organization differs from its metadata');
  const expectedStatus =
    event.type === 'payment.refunded' ? Payment.REFUNDED : Payment.ACCEPTED;
  if (event.checkoutPaymentStatus !== expectedStatus)
    invalid('Token-pack settlement has not been verified');
  return {
    providerId: provider.data,
    metadata: metadata.data,
    receipt: receipt.data,
  };
}

type Input = ReturnType<typeof parseTokenPackPayment>;
type Snapshot = {
  packId: string;
  tokens: number;
  amountCents: number;
  currency: string;
  checkoutId: string | null;
  discountUsageId?: string | null;
};
function matchesSnapshot(input: Input, snapshot: Snapshot) {
  return (
    input.metadata.packId === snapshot.packId &&
    input.receipt.amountCents === snapshot.amountCents &&
    input.receipt.currency === snapshot.currency
  );
}
async function checkoutSnapshot(input: Input): Promise<Snapshot | null> {
  const id = input.metadata.billingCheckoutId;
  if (!id) return null;
  const [row] = await db
    .select()
    .from(checkouts)
    .where(
      and(
        eq(checkouts.id, id),
        eq(checkouts.organizationId, input.metadata.orgId),
        eq(checkouts.providerId, input.providerId),
        eq(checkouts.userId, input.metadata.userId)
      )
    )
    .limit(1);
  if (
    !row ||
    row.kind !== Kind.TOKEN_PACK ||
    !row.packId ||
    row.amountCents === null ||
    !row.currency
  )
    invalid('Token-pack checkout ownership or terms do not match');
  const snapshot = {
    packId: row.packId,
    tokens: row.expectedAllowance,
    amountCents: row.amountCents,
    currency: row.currency,
    checkoutId: row.id,
    discountUsageId: row.discountUsageId,
  };
  if (!matchesSnapshot(input, snapshot))
    invalid('Token-pack payment differs from its reserved quote');
  return snapshot;
}
function legacySnapshot(input: Input): Snapshot {
  const pack = getTokenPack(input.metadata.packId);
  if (!pack)
    invalid(
      'Token pack not found in billing config; payment requires reconciliation'
    );
  const snapshot = {
    packId: pack.id,
    tokens: pack.tokens,
    amountCents: pack.priceCents,
    currency: paymentCurrency(pack.currency),
    checkoutId: null,
  };
  if (!matchesSnapshot(input, snapshot))
    invalid('Legacy token-pack terms require reconciliation');
  return snapshot;
}

export async function fulfilTokenPackEvent({
  event,
  providerId,
}: {
  event: WebhookEvent;
  providerId: string;
}): Promise<{ credited: boolean }> {
  if (event.type === 'payment.failed') {
    const metadata = metadataSchema.safeParse(event.providerData?.metadata);
    if (
      metadata.success &&
      metadata.data.billingCheckoutId &&
      event.checkoutPaymentStatus === Payment.FAILED
    ) {
      await bindCheckoutReference(
        {
          id: metadata.data.billingCheckoutId,
          providerId,
          userId: metadata.data.userId,
          organizationId: metadata.data.orgId,
          kind: Kind.TOKEN_PACK,
          packId: metadata.data.packId,
        },
        event.providerCheckoutReference
      );
      await db
        .update(checkouts)
        .set({
          status: Status.FAILED,
          paymentStatus: Payment.FAILED,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(checkouts.id, metadata.data.billingCheckoutId),
            eq(checkouts.organizationId, metadata.data.orgId),
            eq(checkouts.userId, metadata.data.userId),
            eq(checkouts.providerId, providerId),
            eq(checkouts.kind, Kind.TOKEN_PACK),
            eq(checkouts.packId, metadata.data.packId),
            eq(checkouts.paymentStatus, Payment.UNKNOWN)
          )
        );
    }
    return { credited: false };
  }
  if (event.type !== 'payment.completed' && event.type !== 'payment.refunded')
    return { credited: false };
  const input = parseTokenPackPayment(event, providerId),
    snapshot = await checkoutSnapshot(input),
    isRefund = event.type === 'payment.refunded';
  const receiptLock = sql`SELECT pg_advisory_xact_lock(hashtextextended(${'token-pack-payment:' + providerId + ':' + input.receipt.reference},0))`;
  const checkoutId = snapshot?.checkoutId;
  if (checkoutId) {
    await withUserWrite(db, input.metadata.userId, async (tx) => {
      await tx.execute(receiptLock);
      const [current] = await tx
        .select()
        .from(checkouts)
        .where(
          and(
            eq(checkouts.id, checkoutId),
            eq(checkouts.userId, input.metadata.userId),
            eq(checkouts.organizationId, input.metadata.orgId),
            eq(checkouts.providerId, providerId)
          )
        )
        .limit(1)
        .for('update');
      if (
        !current ||
        current.kind !== Kind.TOKEN_PACK ||
        current.packId !== snapshot.packId ||
        current.expectedAllowance !== snapshot.tokens ||
        current.currency !== snapshot.currency ||
        current.amountCents !== snapshot.amountCents
      )
        invalid('Token-pack checkout ownership or terms do not match');
      const [prior] = await tx
        .select({ id: receipts.checkoutId })
        .from(receipts)
        .where(
          and(
            eq(receipts.providerId, providerId),
            eq(receipts.paymentReference, input.receipt.reference)
          )
        )
        .limit(1);
      if (prior && prior.id !== checkoutId)
        invalid('Token-pack receipt ownership or amount differs');
      // A pre-upgrade status without its charge identity cannot prove this is the same payment.
      if (
        current.paymentStatus === Payment.UNKNOWN ||
        current.paymentStatus === Payment.FAILED
      )
        await tx
          .insert(observations)
          .values({
            checkoutId,
            providerId,
            paymentReference: input.receipt.reference,
          })
          .onConflictDoNothing();
      const [bound] = await tx
        .select()
        .from(observations)
        .where(eq(observations.checkoutId, checkoutId))
        .limit(1);
      if (!bound)
        invalid(
          'Token-pack payment identity is missing or bound to another checkout'
        );
      if (
        bound.providerId !== providerId ||
        bound.paymentReference !== input.receipt.reference
      )
        invalid('Checkout is already bound to another token-pack payment');
      await bindCheckoutReference(
        {
          id: checkoutId,
          providerId,
          userId: input.metadata.userId,
          organizationId: input.metadata.orgId,
          kind: Kind.TOKEN_PACK,
          packId: input.metadata.packId,
        },
        event.providerCheckoutReference,
        tx
      );
      await tx
        .update(checkouts)
        .set({
          paymentStatus: isRefund ? Payment.REFUNDED : Payment.ACCEPTED,
          ...(isRefund && { status: Status.REVIEW }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(checkouts.id, checkoutId),
            eq(checkouts.userId, input.metadata.userId),
            isRefund
              ? ne(checkouts.status, Status.REFUNDED)
              : ne(checkouts.paymentStatus, Payment.REFUNDED)
          )
        );
    });
  }
  const result = await withUserWrite(db, input.metadata.userId, async (tx) => {
    await tx.execute(receiptLock);
    if (!checkoutId) {
      const [observed] = await tx
        .select({ id: observations.checkoutId })
        .from(observations)
        .where(
          and(
            eq(observations.providerId, providerId),
            eq(observations.paymentReference, input.receipt.reference)
          )
        )
        .limit(1);
      if (observed) invalid('Token-pack receipt ownership or amount differs');
    }
    // Keep an observed refund authoritative even while its wallet reversal is retrying.
    if (snapshot?.checkoutId) {
      const [current] = await tx
        .select({ paymentStatus: checkouts.paymentStatus })
        .from(checkouts)
        .where(eq(checkouts.id, snapshot.checkoutId))
        .limit(1)
        .for('update');
      if (!isRefund && current?.paymentStatus === Payment.REFUNDED)
        return {
          credited: false,
          refunded: false,
          total: null as number | null,
          reference: input.receipt.reference,
          amountCents: snapshot.amountCents,
        };
    }
    if (snapshot?.checkoutId) {
      const [bound] = await tx
        .select({
          providerId: receipts.providerId,
          paymentReference: receipts.paymentReference,
        })
        .from(receipts)
        .where(eq(receipts.checkoutId, snapshot.checkoutId))
        .limit(1);
      if (
        bound &&
        (bound.providerId !== providerId ||
          bound.paymentReference !== input.receipt.reference)
      )
        invalid('Checkout is already bound to another token-pack payment');
    }
    const [existing] = await tx
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.providerId, providerId),
          eq(receipts.paymentReference, input.receipt.reference)
        )
      )
      .limit(1)
      .for('update');
    if (
      existing &&
      (existing.organizationId !== input.metadata.orgId ||
        existing.userId !== input.metadata.userId ||
        existing.checkoutId !== (input.metadata.billingCheckoutId ?? null) ||
        !matchesSnapshot(input, {
          ...existing,
          checkoutId: existing.checkoutId,
        }))
    )
      invalid('Token-pack receipt ownership or amount differs');
    const quote = existing ?? snapshot ?? legacySnapshot(input);
    const nativePaymentId = existing?.id ?? crypto.randomUUID();
    const recordAmounts = async () => {
      if (snapshot?.checkoutId && !isRefund && !existing?.refundedAt)
        await recordCheckoutPaymentAmounts(
          tx,
          {
            checkoutId: snapshot.checkoutId,
            kind: Kind.TOKEN_PACK,
            organizationId: input.metadata.orgId,
            providerId,
            nativePaymentId,
            receipt: {
              reference: input.receipt.reference,
              amountCents: quote.amountCents,
              currency: quote.currency,
              paidAt: existing?.paidAt ?? input.receipt.paidAt,
            },
          },
          event.paymentAmounts
        );
    };
    if (existing?.refundedAt || (!isRefund && existing?.ledgerId)) {
      await recordAmounts();
      return {
        credited: false,
        refunded: false,
        total: null as number | null,
        reference: input.receipt.reference,
        amountCents: quote.amountCents,
      };
    }
    let total: number | null = null,
      ledgerId: string | null = null,
      refundLedgerId: string | null = null,
      refundedTokens = 0;
    if (!isRefund) {
      ledgerId = crypto.randomUUID();
      total = await addTokens(
        input.metadata.orgId,
        quote.tokens,
        'purchase',
        {
          packId: quote.packId,
          providerId,
          paymentReference: input.receipt.reference,
        },
        { bucket: 'purchased', tx, transactionId: ledgerId }
      );
    } else if (existing?.ledgerId) {
      const [credit] = await tx
        .select({ id: saasTokenTransactions.id })
        .from(saasTokenTransactions)
        .where(
          and(
            eq(saasTokenTransactions.id, existing.ledgerId),
            eq(saasTokenTransactions.organizationId, input.metadata.orgId),
            eq(saasTokenTransactions.amount, existing.tokens),
            eq(saasTokenTransactions.reason, 'purchase')
          )
        )
        .limit(1);
      if (!credit) invalid('Original token-pack ledger receipt is unavailable');
      const [wallet] = await tx
        .select({ purchased: saasTokenBalances.balance })
        .from(saasTokenBalances)
        .where(eq(saasTokenBalances.organizationId, input.metadata.orgId))
        .limit(1)
        .for('update');
      refundedTokens = Math.min(existing.tokens, wallet?.purchased ?? 0);
      if (refundedTokens > 0) {
        refundLedgerId = crypto.randomUUID();
        total = await deductTokens(
          input.metadata.orgId,
          refundedTokens,
          'refund',
          {
            packId: quote.packId,
            providerId,
            paymentReference: input.receipt.reference,
          },
          { tx, transactionId: refundLedgerId, spendOrder: 'purchased-first' }
        );
      }
    }
    const now = new Date();
    if (existing)
      await tx
        .update(receipts)
        .set({ refundedAt: now, refundLedgerId, refundedTokens })
        .where(eq(receipts.id, existing.id));
    else
      await tx.insert(receipts).values({
        id: nativePaymentId,
        organizationId: input.metadata.orgId,
        userId: input.metadata.userId,
        providerId,
        paymentReference: input.receipt.reference,
        checkoutId: snapshot?.checkoutId ?? null,
        packId: quote.packId,
        tokens: quote.tokens,
        amountCents: quote.amountCents,
        currency: quote.currency,
        paidAt: input.receipt.paidAt,
        ledgerId,
        refundedAt: isRefund ? now : null,
        refundLedgerId,
        refundedTokens,
      });
    if (snapshot?.checkoutId)
      await tx
        .update(checkouts)
        .set({
          status: isRefund ? Status.REFUNDED : Status.FULFILLED,
          paymentStatus: isRefund ? Payment.REFUNDED : Payment.ACCEPTED,
          allowanceCredited: !isRefund,
          processedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(checkouts.id, snapshot.checkoutId),
            eq(checkouts.userId, input.metadata.userId)
          )
        );
    await recordAmounts();
    return {
      credited: !isRefund,
      refunded: isRefund && !!existing?.ledgerId,
      total,
      reference: input.receipt.reference,
      amountCents: quote.amountCents,
    };
  });
  if (result.total !== null)
    broadcastTokenBalance(input.metadata.orgId, result.total);
  const reference = 'token_pack:' + providerId + ':' + result.reference;
  if (result.credited) {
    runHook(
      'payment.conversion',
      input.metadata.userId,
      reference,
      result.amountCents
    );
    getSubscriptionsDeps().sendOrgNotification(input.metadata.orgId, {
      title: 'Tokens purchased',
      body: 'Your purchased tokens have been added to your balance.',
      actionUrl: '/account/billing',
    });
  } else if (result.refunded)
    runHook(
      'payment.refund',
      input.metadata.userId,
      reference,
      result.amountCents
    );
  // Last, so a failure cannot hold back the notices above, which are sent only once. It is
  // repeated with the next report of this payment.
  if (!isRefund && checkoutId && snapshot.discountUsageId)
    await finalizeUsage(
      snapshot.discountUsageId,
      input.receipt.reference,
      checkoutId
    );
  return { credited: result.credited };
}
