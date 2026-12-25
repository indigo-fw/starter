import { assertPaymentGrantCredit } from './payment-grant-evidence';
import type { TokenDbClient } from './token-service';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import {
  saasSubscriptionCheckouts as checkouts,
  saasSubscriptionPaymentGrants as grants,
  saasTokenTransactions as ledger,
  saasTokenPackReceipts as packs,
  saasSubscriptions as subscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind,
  CheckoutPaymentStatus,
  SubscriptionCheckoutStatus,
} from '@/core-subscriptions/types/checkout';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import { paymentCurrency } from '@/core/lib/payment-currency';

assertServerRuntime();

const selectionSchema = z
  .object({
    kind: z.enum(['subscription', 'token_pack']),
    paymentId: z.string().uuid(),
    organizationId: z.string().uuid(),
    providerId: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();
const receiptSchema = z
  .object({
    reference: z
      .string()
      .min(1)
      .max(255)
      .refine((s) => s === s.trim()),
    amountCents: z.number().int().min(0).max(2147483647),
    currency: z.string().regex(/^[A-Za-z]{3}$/),
    paidAt: z.date(),
  })
  .strict();

export interface PurchaseEvidenceSelection {
  kind: 'subscription' | 'token_pack';
  paymentId: string;
  /** Caller must authorize this organization before passing its database client. */
  organizationId: string;
  providerId: string;
}

function refuse(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Native purchase evidence needs reconciliation',
  });
}

function paymentReceipt(row: {
  paymentReference: string;
  amountCents: number;
  currency: string;
  paidAt: Date;
}) {
  const parsed = receiptSchema.safeParse({
    reference: row.paymentReference,
    amountCents: row.amountCents,
    currency: row.currency,
    paidAt: row.paidAt,
  });
  if (!parsed.success) refuse();
  try {
    return { ...parsed.data, currency: paymentCurrency(parsed.data.currency) };
  } catch {
    refuse();
  }
}

/**
 * One bounded SQL snapshot through the caller's client. Returns committed native
 * payment/fulfilment evidence, not bank settlement, refund completeness, access
 * eligibility, site attribution or permission to dispatch analytics.
 */
export async function readCommittedPurchase(
  tx: Pick<TokenDbClient, 'select'>,
  raw: PurchaseEvidenceSelection
) {
  const parsed = selectionSchema.safeParse(raw);
  if (!parsed.success)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid purchase evidence selection',
    });
  const input = parsed.data;
  if (input.kind === 'subscription') {
    const [row] = await tx
      .select({
        receipt: grants,
        parentId: subscriptions.id,
        credit: ledger,
      })
      .from(grants)
      .leftJoin(
        subscriptions,
        and(
          eq(subscriptions.id, grants.subscriptionId),
          eq(subscriptions.organizationId, grants.organizationId),
          eq(subscriptions.providerId, grants.providerId)
        )
      )
      .leftJoin(ledger, eq(ledger.id, grants.ledgerId))
      .where(
        and(
          eq(grants.id, input.paymentId),
          eq(grants.organizationId, input.organizationId),
          eq(grants.providerId, input.providerId)
        )
      )
      .limit(1);
    if (!row) return null;
    if (!row.parentId) refuse();
    assertPaymentGrantCredit(row.receipt, row.credit);
    return {
      kind: input.kind,
      nativePaymentId: row.receipt.id,
      organizationId: row.receipt.organizationId,
      providerId: row.receipt.providerId,
      state: 'settled' as const,
      receipt: paymentReceipt(row.receipt),
    };
  }
  const [row] = await tx
    .select({
      receipt: packs,
      credit: ledger,
      checkout: {
        id: checkouts.id,
        organizationId: checkouts.organizationId,
        providerId: checkouts.providerId,
        kind: checkouts.kind,
        packId: checkouts.packId,
        amountCents: checkouts.amountCents,
        currency: checkouts.currency,
        expectedAllowance: checkouts.expectedAllowance,
        status: checkouts.status,
        paymentStatus: checkouts.paymentStatus,
        allowanceCredited: checkouts.allowanceCredited,
      },
    })
    .from(packs)
    .leftJoin(ledger, eq(ledger.id, packs.ledgerId))
    .leftJoin(checkouts, eq(checkouts.id, packs.checkoutId))
    .where(
      and(
        eq(packs.id, input.paymentId),
        eq(packs.organizationId, input.organizationId),
        eq(packs.providerId, input.providerId)
      )
    )
    .limit(1);
  if (!row) return null;
  const receipt = paymentReceipt(row.receipt);
  if (
    row.receipt.checkoutId &&
    (!row.checkout ||
      row.checkout.organizationId !== input.organizationId ||
      row.checkout.providerId !== input.providerId ||
      row.checkout.kind !== BillingCheckoutKind.TOKEN_PACK ||
      row.checkout.packId !== row.receipt.packId ||
      row.checkout.amountCents !== receipt.amountCents ||
      row.checkout.currency?.toLowerCase() !== receipt.currency ||
      row.checkout.expectedAllowance !== row.receipt.tokens)
  )
    refuse();
  if (
    row.receipt.refundedAt ||
    row.receipt.refundLedgerId ||
    row.receipt.refundedTokens !== 0 ||
    row.checkout?.paymentStatus === CheckoutPaymentStatus.REFUNDED ||
    row.checkout?.status === SubscriptionCheckoutStatus.REFUNDED
  )
    return {
      kind: input.kind,
      nativePaymentId: row.receipt.id,
      organizationId: row.receipt.organizationId,
      providerId: row.receipt.providerId,
      state: 'refunded' as const,
      receipt,
    };
  if (
    row.checkout &&
    (row.checkout.status !== SubscriptionCheckoutStatus.FULFILLED ||
      row.checkout.paymentStatus !== CheckoutPaymentStatus.ACCEPTED ||
      !row.checkout.allowanceCredited)
  )
    refuse();
  const credit = row.credit,
    metadata: unknown = credit?.metadata;
  if (
    !credit ||
    row.receipt.tokens <= 0 ||
    credit.amount !== row.receipt.tokens ||
    credit.organizationId !== input.organizationId ||
    credit.reason !== 'purchase' ||
    typeof metadata !== 'object' ||
    metadata === null ||
    !('packId' in metadata) ||
    metadata.packId !== row.receipt.packId ||
    !('providerId' in metadata) ||
    metadata.providerId !== row.receipt.providerId ||
    !('paymentReference' in metadata) ||
    metadata.paymentReference !== row.receipt.paymentReference ||
    !('bucket' in metadata) ||
    metadata.bucket !== 'purchased'
  )
    refuse();
  return {
    kind: input.kind,
    nativePaymentId: row.receipt.id,
    organizationId: row.receipt.organizationId,
    providerId: row.receipt.providerId,
    state: 'settled' as const,
    receipt,
  };
}
