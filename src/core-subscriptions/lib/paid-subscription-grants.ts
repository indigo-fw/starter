import { lockSubscriptionAccount } from './lock-subscription-account';
import { assertPaymentGrantLedger } from './payment-grant-evidence';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import type { SubscriptionPaymentReceipt } from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { getBillingConfig } from '@/core-subscriptions/lib/billing-config';
import {
  addTokens,
  broadcastTokenBalance,
} from '@/core-subscriptions/lib/token-service';
import {
  saasSubscriptionPaymentGrants,
  saasSubscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import { db } from '@/server/db';

const inputSchema = z
  .object({
    providerId: z.string().min(1).max(50),
    providerSubscriptionId: z
      .string()
      .min(1)
      .max(255)
      .refine((value) => value === value.trim()),
    organizationId: z.string().uuid().optional(),
    subscriptionId: z.string().uuid().optional(),
    providerCustomerId: z.string().min(1).max(255).optional(),
    providerPriceId: z.string().min(1).max(255).optional(),
    planId: z.string().min(1).max(50),
    interval: z.enum(['monthly', 'quarterly', 'yearly']),
    periodStart: z.date(),
    periodEnd: z.date(),
    tokens: z.number().int().min(0).max(100_000).optional(),
    receipt: z
      .object({
        reference: z
          .string()
          .min(1)
          .max(255)
          .refine((value) => value === value.trim()),
        amountCents: z.number().int().min(0).max(2147483647),
        currency: z
          .string()
          .regex(/^[A-Za-z]{3}$/)
          .transform((value) => value.toLowerCase()),
        paidAt: z.date(),
      })
      .strict(),
  })
  .strict()
  .refine((value) => value.periodEnd > value.periodStart, {
    message: 'Invalid paid period',
  });

export interface PaidSubscriptionInput {
  providerId: string;
  providerSubscriptionId: string;
  organizationId?: string;
  subscriptionId?: string;
  providerCustomerId?: string;
  providerPriceId?: string;
  planId: string;
  interval: 'monthly' | 'quarterly' | 'yearly';
  periodStart: Date;
  periodEnd: Date;
  /** Set when the offer sold this term with another amount than the plan has. */
  tokens?: number;
  receipt: SubscriptionPaymentReceipt;
}

export function validatePaidSubscription(raw: unknown) {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid subscription payment evidence',
    });
  const input = parsed.data;
  const config = getBillingConfig();
  const policy = config.rollingTokenGrant;
  if (
    !policy ||
    config.resetBalanceOnGrant ||
    config.planTokenValidityMonths ||
    config.yearlyTokenGrant === 'upfront'
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Payment grants require a compatible rolling policy',
    });
  }
  return { input, policy };
}

/** Call only with verified settlement evidence, never a generic status notification. */
export async function grantPaidSubscriptionTokens(
  raw: PaidSubscriptionInput
): Promise<boolean> {
  const { input, policy } = validatePaidSubscription(raw);
  const [owner] = await db
    .select({
      id: saasSubscriptions.id,
      organizationId: saasSubscriptions.organizationId,
    })
    .from(saasSubscriptions)
    .where(
      and(
        eq(saasSubscriptions.providerId, input.providerId),
        eq(
          saasSubscriptions.providerSubscriptionId,
          input.providerSubscriptionId
        ),
        input.organizationId
          ? eq(saasSubscriptions.organizationId, input.organizationId)
          : undefined
      )
    )
    .limit(1);
  if (!owner)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Subscription must be recorded before payment fulfilment',
    });
  let balance: number | null = null;
  const credited = await db.transaction(async (tx) => {
    await lockSubscriptionAccount(tx, owner.organizationId);
    const [sub] = await tx
      .select()
      .from(saasSubscriptions)
      .where(
        and(
          eq(saasSubscriptions.id, owner.id),
          eq(saasSubscriptions.organizationId, owner.organizationId),
          eq(saasSubscriptions.providerId, input.providerId),
          eq(
            saasSubscriptions.providerSubscriptionId,
            input.providerSubscriptionId
          )
        )
      )
      .limit(1)
      .for('update');
    if (
      !sub ||
      (input.subscriptionId !== undefined && sub.id !== input.subscriptionId) ||
      (input.providerCustomerId !== undefined &&
        sub.providerCustomerId !== input.providerCustomerId)
    )
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Payment target does not match the recorded subscription',
      });
    const [existing] = await tx
      .select()
      .from(saasSubscriptionPaymentGrants)
      .where(
        and(
          eq(saasSubscriptionPaymentGrants.providerId, input.providerId),
          eq(
            saasSubscriptionPaymentGrants.paymentReference,
            input.receipt.reference
          )
        )
      )
      .limit(1);
    if (existing) {
      if (
        existing.organizationId !== owner.organizationId ||
        existing.subscriptionId !== owner.id ||
        existing.planId !== input.planId ||
        existing.interval !== input.interval ||
        existing.periodStart.getTime() !== input.periodStart.getTime() ||
        existing.periodEnd.getTime() !== input.periodEnd.getTime() ||
        existing.amountCents !== input.receipt.amountCents ||
        existing.currency !== input.receipt.currency ||
        (input.tokens !== undefined && existing.tokenAmount !== input.tokens) ||
        existing.paidAt.getTime() !== input.receipt.paidAt.getTime()
      ) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Payment receipt is bound to different fulfilment evidence',
        });
      }
      await assertPaymentGrantLedger(tx, existing);
      return false;
    }
    if (
      (input.providerPriceId !== undefined &&
        sub.providerPriceId !== input.providerPriceId) ||
      sub.status !== 'active' ||
      sub.planId !== input.planId ||
      sub.interval !== input.interval ||
      sub.currentPeriodStart?.getTime() !== input.periodStart.getTime() ||
      sub.currentPeriodEnd?.getTime() !== input.periodEnd.getTime()
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Paid subscription period must be reconciled before granting',
      });
    }
    const plan = getSubscriptionsDeps().getPlan(sub.planId);
    const amount = input.tokens ?? plan?.monthlyTokens ?? 0;
    if (
      !plan ||
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      amount > 2147483647
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Invalid paid plan allowance',
      });
    }
    const id = crypto.randomUUID();
    const ledgerId = amount > 0 ? crypto.randomUUID() : null;
    const [claimed] = await tx
      .insert(saasSubscriptionPaymentGrants)
      .values({
        id,
        providerId: input.providerId,
        paymentReference: input.receipt.reference,
        organizationId: owner.organizationId,
        subscriptionId: sub.id,
        planId: sub.planId,
        interval: input.interval,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        amountCents: input.receipt.amountCents,
        currency: input.receipt.currency,
        paidAt: input.receipt.paidAt,
        tokenAmount: amount,
        tokenBucket: policy.bucket,
        ledgerId,
      })
      .onConflictDoNothing()
      .returning({ id: saasSubscriptionPaymentGrants.id });
    if (!claimed)
      throw new TRPCError({
        code: 'CONFLICT',
        message:
          'Payment receipt was concurrently claimed; retry reconciliation',
      });
    if (amount > 0 && ledgerId) {
      balance = await addTokens(
        owner.organizationId,
        amount,
        'subscription_grant',
        {
          paymentGrantId: id,
          subscriptionId: sub.id,
          planId: sub.planId,
          paymentReference: input.receipt.reference,
          providerId: input.providerId,
        },
        { tx, bucket: policy.bucket, transactionId: ledgerId }
      );
    }
    return true;
  });
  if (balance !== null) broadcastTokenBalance(owner.organizationId, balance);
  return credited;
}
