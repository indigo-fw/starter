import { recordCheckoutPaymentAmounts } from './checkout-payment-amounts';
import { subscriptionCheckoutPaymentLinks as links } from './checkout-payment-link-record';
import { assertPaymentGrantLedger } from './payment-grant-evidence';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { SubscriptionPaymentReceipt } from '@/core-payments/types/payment';
import {
  saasSubscriptionCheckouts as checkouts,
  saasSubscriptionPaymentGrants as grants,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind as Kind,
  CheckoutPaymentStatus as Payment,
  SubscriptionCheckoutStatus as Status,
} from '@/core-subscriptions/types/checkout';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';

assertServerRuntime();

const reference = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => value === value.trim());
const scopeSchema = z
  .object({
    checkoutId: z.string().uuid(),
    organizationId: z.string().uuid(),
    providerId: z.string().min(1).max(50),
    providerCheckoutReference: reference,
    subscriptionId: z.string().uuid(),
    receipt: z
      .object({
        reference,
        amountCents: z.number().int().min(1).max(2147483647),
        currency: z.string().regex(/^[a-z]{3}$/),
        paidAt: z.date(),
      })
      .strict(),
  })
  .strict();

export interface VerifiedCheckoutPayment {
  checkoutId: string;
  organizationId: string;
  providerId: string;
  providerCheckoutReference: string;
  subscriptionId: string;
  receipt: SubscriptionPaymentReceipt;
}

/** Hash native values before JavaScript Date drops timestamp precision. */
export function subscriptionCheckoutReceiptDigest() {
  return sql<string>`encode(sha256(convert_to(jsonb_build_array(
    'subscription-checkout-grant-v1'::text, ${grants.id}, ${grants.organizationId},
    ${grants.providerId}, ${grants.subscriptionId}, ${grants.paymentReference},
    ${grants.planId}, ${grants.interval}, ${grants.periodStart}, ${grants.periodEnd},
    ${grants.amountCents}, ${grants.currency}, ${grants.paidAt}, ${grants.tokenAmount},
    ${grants.tokenBucket}, ${grants.ledgerId}
  )::text, 'UTF8')), 'hex')`;
}

function refuse(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Original checkout and paid receipt need reconciliation',
  });
}

/** Verified processor evidence only. Caller holds the original actor's write fence. */
export async function recordVerifiedCheckoutPayment(
  tx: DrizzleDBOrTx,
  userId: string,
  raw: VerifiedCheckoutPayment,
  paymentAmounts?: unknown
) {
  const parsed = scopeSchema.safeParse(raw);
  if (!parsed.success || !z.string().uuid().safeParse(userId).success) refuse();
  const input = parsed.data;
  const [row] = await tx
    .select({
      checkout: checkouts,
      grant: grants,
      receiptSha256: subscriptionCheckoutReceiptDigest(),
    })
    .from(checkouts)
    .innerJoin(
      grants,
      and(
        eq(grants.organizationId, checkouts.organizationId),
        eq(grants.providerId, checkouts.providerId),
        eq(grants.subscriptionId, checkouts.subscriptionId),
        eq(grants.paymentReference, input.receipt.reference),
        eq(grants.paidAt, input.receipt.paidAt)
      )
    )
    .where(
      and(
        eq(checkouts.id, input.checkoutId),
        eq(checkouts.userId, userId),
        eq(checkouts.organizationId, input.organizationId),
        eq(checkouts.providerId, input.providerId),
        eq(checkouts.subscriptionId, input.subscriptionId),
        eq(checkouts.providerReference, input.providerCheckoutReference),
        eq(checkouts.kind, Kind.SUBSCRIPTION),
        eq(checkouts.status, Status.FULFILLED),
        eq(checkouts.paymentStatus, Payment.ACCEPTED)
      )
    )
    .limit(1)
    .for('share');
  if (
    !row ||
    !z.string().uuid().safeParse(row.grant.id).success ||
    row.checkout.planId !== row.grant.planId ||
    row.checkout.interval !== row.grant.interval ||
    (row.checkout.expectedAllowance > 0 && !row.checkout.allowanceCredited) ||
    (row.checkout.amountCents !== null &&
      row.checkout.amountCents !== input.receipt.amountCents) ||
    (row.checkout.currency !== null &&
      row.checkout.currency !== input.receipt.currency) ||
    row.grant.amountCents !== input.receipt.amountCents ||
    row.grant.currency !== input.receipt.currency ||
    row.grant.paidAt.getTime() !== input.receipt.paidAt.getTime() ||
    row.grant.paidAt.getTime() <
      Math.floor(row.checkout.createdAt.getTime() / 1000) * 1000
  )
    refuse();
  await assertPaymentGrantLedger(tx, row.grant);
  const value = {
    checkoutId: input.checkoutId,
    paymentGrantId: row.grant.id,
    organizationId: input.organizationId,
    providerId: input.providerId,
    subscriptionId: input.subscriptionId,
    checkoutKind: Kind.SUBSCRIPTION,
    providerCheckoutReference: input.providerCheckoutReference,
    receiptSha256: row.receiptSha256,
  };
  const [inserted] = await tx
    .insert(links)
    .values({ ...value, createdAt: new Date() })
    .onConflictDoNothing()
    .returning({ checkoutId: links.checkoutId });
  if (!inserted) {
    const [existing] = await tx
      .select()
      .from(links)
      .where(eq(links.checkoutId, input.checkoutId))
      .limit(1);
    if (
      !existing ||
      Object.entries(value).some(
        ([key, item]) => existing[key as keyof typeof value] !== item
      )
    )
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Checkout or payment already has a different native link',
      });
  }
  await recordCheckoutPaymentAmounts(
    tx,
    {
      checkoutId: input.checkoutId,
      kind: Kind.SUBSCRIPTION,
      organizationId: input.organizationId,
      providerId: input.providerId,
      nativePaymentId: row.grant.id,
      receipt: input.receipt,
    },
    paymentAmounts
  );
  return {
    status: inserted ? ('linked' as const) : ('existing' as const),
    nativePaymentId: row.grant.id,
  };
}

/** An activated callback has no borrowed transaction; reacquire and recheck the original owner. */
export async function linkVerifiedActivatedCheckout(
  db: DrizzleDB,
  userId: string,
  input: VerifiedCheckoutPayment,
  paymentAmounts?: unknown
) {
  if (!z.string().uuid().safeParse(userId).success) refuse();
  return withUserWrite(db, userId, (tx) =>
    recordVerifiedCheckoutPayment(tx, userId, input, paymentAmounts)
  );
}
