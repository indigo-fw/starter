import { lockSubscriptionAccount } from './lock-subscription-account';
import { checkSubscriptionPeriod } from './subscription-period';
import { assertRevision, rowRevision } from './subscription-revision';
import { TRPCError } from '@trpc/server';
import { and, eq, getTableColumns, isNull, or } from 'drizzle-orm';
import { z } from 'zod';

import {
  saasSubscriptionCheckouts,
  saasSubscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import { CheckoutPaymentStatus } from '@/core-subscriptions/types/checkout';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { createLogger } from '@/core/lib/infra/logger';
import { type DrizzleDBOrTx, db } from '@/server/db';

const logger = createLogger('subscription-activation');
const activationSchema = z
  .object({
    organizationId: z.string().uuid(),
    subscriptionId: z.string().uuid().optional(),
    planId: z.string().min(1).max(50),
    providerId: z.string().min(1).max(50),
    interval: z.enum(['monthly', 'quarterly', 'yearly']),
    providerCustomerId: z.string().max(255),
    providerSubscriptionId: z.string().min(1).max(255).optional(),
    providerPriceId: z.string().min(1).max(255).optional(),
    status: z.string().min(1).max(30).optional(),
    periodStart: z.date().optional(),
    periodEnd: z.date().optional(),
    trialEnd: z.date().optional(),
  })
  .strict()
  .refine(
    (value) =>
      !value.periodStart ||
      !value.periodEnd ||
      value.periodEnd > value.periodStart,
    { message: 'Invalid subscription period' }
  );
export type SubscriptionActivationInput = z.input<typeof activationSchema>;

/** A local target is trusted reconciliation input, never an unverified browser choice. */
export async function activateSubscription(
  raw: SubscriptionActivationInput,
  firstCharge?: { checkoutId: string; ownerId: string },
  source: 'service' | 'webhook' = 'service',
  expectedRevision?: string | null
) {
  const parsed = activationSchema.safeParse(raw);
  if (!parsed.success)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid subscription activation',
    });
  const input = parsed.data;
  const activate = async (tx: DrizzleDBOrTx) => {
    await lockSubscriptionAccount(tx, input.organizationId);
    const scope = and(
      eq(saasSubscriptions.organizationId, input.organizationId),
      eq(saasSubscriptions.providerId, input.providerId)
    );
    const candidates = await tx
      .select({ ...getTableColumns(saasSubscriptions), revision: rowRevision })
      .from(saasSubscriptions)
      .where(
        input.subscriptionId
          ? and(scope, eq(saasSubscriptions.id, input.subscriptionId))
          : input.providerSubscriptionId
            ? eq(
                saasSubscriptions.providerSubscriptionId,
                input.providerSubscriptionId
              )
            : scope
      )
      .limit(2)
      .for('update');
    if (candidates.length > 1)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Ambiguous subscription activation; explicit target required',
      });
    const existing = candidates[0];
    assertRevision(expectedRevision, existing?.revision ?? null);
    if (input.subscriptionId && !existing)
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Subscription target not found',
      });
    if (
      existing &&
      (existing.organizationId !== input.organizationId ||
        existing.providerId !== input.providerId ||
        (input.providerSubscriptionId !== undefined &&
          existing.providerSubscriptionId !== input.providerSubscriptionId) ||
        (input.providerCustomerId &&
          existing.providerCustomerId &&
          existing.providerCustomerId !== input.providerCustomerId))
    )
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Subscription identity conflicts with activation',
      });
    if (
      existing &&
      !input.subscriptionId &&
      !input.providerSubscriptionId &&
      (existing.providerSubscriptionId !== null ||
        !['active', 'trialing', 'past_due'].includes(existing.status))
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'Historical or referenced subscription requires an explicit target',
      });
    const values = {
      planId: input.planId,
      interval: input.interval,
      status: input.status ?? 'active',
      providerPriceId: input.providerPriceId ?? null,
      currentPeriodStart: input.periodStart ?? null,
      currentPeriodEnd: input.periodEnd ?? null,
      trialEnd: input.trialEnd ?? null,
    };
    if (existing) {
      const periodStart = input.periodStart ?? existing.currentPeriodStart;
      const periodEnd = input.periodEnd ?? existing.currentPeriodEnd;
      checkSubscriptionPeriod(existing, input, source === 'webhook');
      await tx
        .update(saasSubscriptions)
        .set({
          ...values,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          providerPriceId: input.providerPriceId ?? existing.providerPriceId,
          trialEnd: input.trialEnd ?? existing.trialEnd,
          providerCustomerId:
            input.providerCustomerId || existing.providerCustomerId,
          updatedAt: new Date(),
        })
        .where(and(scope, eq(saasSubscriptions.id, existing.id)));
      return { subscriptionId: existing.id, created: false };
    }
    // Different accounts do not share the account lock. The unique provider reference
    // arbitrates their race; a loser must not update or acquire the winner's row.
    const [inserted] = await tx
      .insert(saasSubscriptions)
      .values({
        ...values,
        organizationId: input.organizationId,
        providerId: input.providerId,
        providerCustomerId: input.providerCustomerId,
        providerSubscriptionId: input.providerSubscriptionId ?? null,
      })
      .onConflictDoNothing()
      .returning({ id: saasSubscriptions.id });
    if (!inserted)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Subscription identity was claimed concurrently',
      });
    return { subscriptionId: inserted.id, created: true };
  };
  const result = firstCharge
    ? await withUserWrite(db, firstCharge.ownerId, async (tx) => {
        const activated = await activate(tx);
        const [linked] = await tx
          .update(saasSubscriptionCheckouts)
          .set({
            subscriptionId: activated.subscriptionId,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(saasSubscriptionCheckouts.id, firstCharge.checkoutId),
              eq(saasSubscriptionCheckouts.userId, firstCharge.ownerId),
              eq(
                saasSubscriptionCheckouts.organizationId,
                input.organizationId
              ),
              eq(saasSubscriptionCheckouts.providerId, input.providerId),
              eq(
                saasSubscriptionCheckouts.paymentStatus,
                CheckoutPaymentStatus.ACCEPTED
              ),
              or(
                isNull(saasSubscriptionCheckouts.subscriptionId),
                eq(
                  saasSubscriptionCheckouts.subscriptionId,
                  activated.subscriptionId
                )
              )
            )
          )
          .returning({ id: saasSubscriptionCheckouts.id });
        if (!linked)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'First-charge checkout changed before activation',
          });
        return activated;
      })
    : await db.transaction(activate);
  logger.info('Subscription activated', {
    organizationId: input.organizationId,
    planId: input.planId,
    providerId: input.providerId,
  });
  return result;
}
