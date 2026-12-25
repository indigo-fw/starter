import { and, eq, sql } from 'drizzle-orm';
import { boolean, integer, pgTable, uuid, varchar } from 'drizzle-orm/pg-core';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import type { PurchaseCheckoutEvidence } from '@/core-payments/types/purchase-analytics';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import type { DrizzleDBOrTx } from '@/server/db';

assertServerRuntime();

const amounts = pgTable('saas_checkout_payment_amounts', {
  checkoutId: uuid('checkout_id').primaryKey(),
  receiptSha256: varchar('receipt_sha256', { length: 64 }).notNull(),
  taxCents: integer('tax_cents').notNull(),
  shippingCents: integer('shipping_cents').notNull(),
  conflicted: boolean('conflicted').notNull().default(false),
});

const cents = z.number().int().min(0).max(2147483647);
const verifiedAmounts = z
  .object({
    reference: z.string().min(1).max(255),
    currency: z.string().regex(/^[a-z]{3}$/),
    amountCents: cents.min(1),
    taxCents: cents,
    shippingCents: cents,
  })
  .strict();

type NativeCheckoutReceipt = Pick<
  PurchaseCheckoutEvidence,
  | 'checkoutId'
  | 'kind'
  | 'organizationId'
  | 'providerId'
  | 'nativePaymentId'
  | 'receipt'
>;

function receiptDigest(payment: NativeCheckoutReceipt) {
  const { receipt } = payment;
  return createHash('sha256')
    .update(
      JSON.stringify([
        'checkout-payment-amounts-v1',
        payment.checkoutId,
        payment.kind,
        payment.organizationId,
        payment.providerId,
        payment.nativePaymentId,
        receipt.reference,
        receipt.amountCents,
        receipt.currency,
        receipt.paidAt.getTime(),
      ])
    )
    .digest('hex');
}

/** Caller holds the checkout and has verified the native payment it is recording. */
export async function recordCheckoutPaymentAmounts(
  tx: DrizzleDBOrTx,
  payment: NativeCheckoutReceipt,
  raw: unknown
) {
  if (raw === undefined) return;
  const parsed = verifiedAmounts.safeParse(raw);
  if (!parsed.success) return;
  const { reference, currency, amountCents, taxCents, shippingCents } =
    parsed.data;
  if (
    reference !== payment.receipt.reference ||
    currency !== payment.receipt.currency ||
    amountCents !== payment.receipt.amountCents ||
    taxCents + shippingCents > amountCents
  )
    return;
  const receiptSha256 = receiptDigest(payment);
  await tx
    .insert(amounts)
    .values({
      checkoutId: payment.checkoutId,
      receiptSha256,
      taxCents,
      shippingCents,
    })
    .onConflictDoUpdate({
      target: amounts.checkoutId,
      set: { conflicted: true },
      setWhere: sql`NOT ${amounts.conflicted} AND
      (${amounts.receiptSha256}, ${amounts.taxCents}, ${amounts.shippingCents})
        IS DISTINCT FROM (${receiptSha256}, ${taxCents}, ${shippingCents})`,
    });
}

/** Resolve optional amounts after the correlated receipt and current actor have been verified. */
export async function readCheckoutPaymentAmounts(
  tx: DrizzleDBOrTx,
  payment: Readonly<PurchaseCheckoutEvidence>
) {
  if (payment.state !== 'settled' || payment.kind === 'store_order')
    return null;
  return originalAmounts(tx, payment);
}
/** Only the server-side correction path may re-read a recorded historical amount after refund. */
export async function readRefundedPackAmounts(
  tx: DrizzleDBOrTx,
  payment: Readonly<PurchaseCheckoutEvidence>
) {
  if (payment.state !== 'refunded' || payment.kind !== 'token_pack')
    return null;
  return originalAmounts(tx, payment);
}
async function originalAmounts(
  tx: DrizzleDBOrTx,
  payment: Readonly<PurchaseCheckoutEvidence>
) {
  const [row] = await tx
    .select({
      taxCents: amounts.taxCents,
      shippingCents: amounts.shippingCents,
    })
    .from(amounts)
    .where(
      and(
        eq(amounts.checkoutId, payment.checkoutId),
        eq(amounts.receiptSha256, receiptDigest(payment)),
        eq(amounts.conflicted, false)
      )
    )
    .limit(1)
    .for('share');
  return row && row.taxCents + row.shippingCents <= payment.receipt.amountCents
    ? row
    : null;
}
