import { lockSubscriptionAccount } from './lock-subscription-account';
import { getBillingSubscription } from './subscription-access';
import {
  checkSubscriptionPeriod,
  closedSubscription,
} from './subscription-period';
import { assertRevision, rowRevision } from './subscription-revision';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';

import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';
import { db } from '@/server/db';

export { activateSubscription } from './subscription-activation';

export async function readSubscriptionRevision(
  providerId: string,
  providerSubscriptionId: string
) {
  const [row] = await db
    .select({ revision: rowRevision })
    .from(saasSubscriptions)
    .where(
      and(
        eq(saasSubscriptions.providerId, providerId),
        eq(saasSubscriptions.providerSubscriptionId, providerSubscriptionId)
      )
    )
    .limit(1);
  return row?.revision ?? null;
}
type SubscriptionIdentity = {
  organizationId?: string;
  subscriptionId?: string;
  providerCustomerId?: string;
};
function verifyTarget(
  expected: SubscriptionIdentity | undefined,
  current: { organizationId: string; id: string; providerCustomerId: string }
) {
  if (!expected) return;
  if (
    (expected.organizationId !== undefined &&
      expected.organizationId !== current.organizationId) ||
    (expected.subscriptionId !== undefined &&
      expected.subscriptionId !== current.id) ||
    (expected.providerCustomerId !== undefined &&
      (!expected.providerCustomerId ||
        expected.providerCustomerId !== current.providerCustomerId))
  )
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Subscription event ownership does not match',
    });
}

/**
 * Update a subscription by provider subscription ID.
 */
export async function updateSubscription(
  providerId: string,
  providerSubscriptionId: string,
  data: {
    planId?: string;
    interval?: 'monthly' | 'quarterly' | 'yearly';
    status?: string;
    providerPriceId?: string;
    periodStart?: Date;
    periodEnd?: Date;
    cancelAtPeriodEnd?: boolean;
    observedPeriod?: { periodStart?: Date; periodEnd?: Date };
  },
  source: 'service' | 'webhook' = 'service',
  expected?: SubscriptionIdentity & { revision?: string | null }
) {
  return db.transaction(async (tx) => {
    const ref = and(
      eq(saasSubscriptions.providerId, providerId),
      eq(saasSubscriptions.providerSubscriptionId, providerSubscriptionId)
    );
    const [target] = await tx
      .select({
        id: saasSubscriptions.id,
        orgId: saasSubscriptions.organizationId,
      })
      .from(saasSubscriptions)
      .where(ref)
      .limit(1);
    if (!target) {
      assertRevision(expected?.revision, null);
      return null;
    }
    await lockSubscriptionAccount(tx, target.orgId);
    const owned = and(
      ref,
      eq(saasSubscriptions.organizationId, target.orgId),
      eq(saasSubscriptions.id, target.id)
    );
    const [current] = await tx
      .select({
        revision: rowRevision,
        status: saasSubscriptions.status,
        providerCustomerId: saasSubscriptions.providerCustomerId,
        currentPeriodStart: saasSubscriptions.currentPeriodStart,
        currentPeriodEnd: saasSubscriptions.currentPeriodEnd,
      })
      .from(saasSubscriptions)
      .where(owned)
      .limit(1)
      .for('update');
    assertRevision(expected?.revision, current?.revision ?? null);
    if (!current) return null;
    verifyTarget(expected, {
      id: target.id,
      organizationId: target.orgId,
      providerCustomerId: current.providerCustomerId,
    });
    if (data.observedPeriod)
      checkSubscriptionPeriod(current, data.observedPeriod, true);
    checkSubscriptionPeriod(current, data, source === 'webhook');
    await tx
      .update(saasSubscriptions)
      .set({
        ...(data.planId !== undefined && { planId: data.planId }),
        ...(data.interval !== undefined && { interval: data.interval }),
        ...(data.status !== undefined && { status: data.status }),
        ...(data.providerPriceId !== undefined && {
          providerPriceId: data.providerPriceId,
        }),
        ...(data.periodStart !== undefined && {
          currentPeriodStart: data.periodStart,
        }),
        ...(data.periodEnd !== undefined && {
          currentPeriodEnd: data.periodEnd,
        }),
        ...(data.cancelAtPeriodEnd !== undefined && {
          cancelAtPeriodEnd: data.cancelAtPeriodEnd,
        }),
        updatedAt: new Date(),
      })
      .where(owned);
    return target.orgId;
  });
}

/**
 * Cancel a subscription by provider subscription ID.
 * If cancelAtPeriodEnd was set, keeps the current plan until period ends.
 * If immediate cancellation, downgrades to free immediately.
 */
export async function cancelSubscription(
  providerId: string,
  providerSubscriptionId: string,
  expected?: SubscriptionIdentity
) {
  // Cancellation can reduce access on a fenced account. Only lock the target
  // row here, without taking a second account lock or reviving closed history.
  return db.transaction(async (tx) => {
    const [sub] = await tx
      .select({
        id: saasSubscriptions.id,
        organizationId: saasSubscriptions.organizationId,
        status: saasSubscriptions.status,
        providerCustomerId: saasSubscriptions.providerCustomerId,
        cancelAtPeriodEnd: saasSubscriptions.cancelAtPeriodEnd,
        currentPeriodEnd: saasSubscriptions.currentPeriodEnd,
      })
      .from(saasSubscriptions)
      .where(
        and(
          eq(saasSubscriptions.providerId, providerId),
          eq(saasSubscriptions.providerSubscriptionId, providerSubscriptionId)
        )
      )
      .limit(1)
      .for('update');
    if (!sub) return null;
    verifyTarget(expected, sub);
    if (closedSubscription(sub.status)) return null;
    const now = new Date();
    const retained = Boolean(
      sub.cancelAtPeriodEnd &&
      sub.currentPeriodEnd &&
      sub.currentPeriodEnd > now
    );
    await tx
      .update(saasSubscriptions)
      .set({
        status: 'canceled',
        ...(retained ? {} : { planId: 'free' }),
        updatedAt: now,
      })
      .where(
        and(
          eq(saasSubscriptions.providerId, providerId),
          eq(saasSubscriptions.providerSubscriptionId, providerSubscriptionId),
          eq(saasSubscriptions.id, sub.id),
          eq(saasSubscriptions.organizationId, sub.organizationId)
        )
      );
    return { organizationId: sub.organizationId, retained };
  });
}

/**
 * Billing lookup: prefer current entitlement, then deterministic latest history.
 * Authorization must use getEntitlementSubscription instead.
 */
export async function getSubscription(orgId: string, providerId?: string) {
  return getBillingSubscription(orgId, providerId);
}

/**
 * Look up organization ID by provider subscription ID.
 */
export async function getOrgByProviderSubscription(
  providerId: string,
  providerSubscriptionId: string
) {
  const [sub] = await db
    .select({ organizationId: saasSubscriptions.organizationId })
    .from(saasSubscriptions)
    .where(
      and(
        eq(saasSubscriptions.providerId, providerId),
        eq(saasSubscriptions.providerSubscriptionId, providerSubscriptionId)
      )
    )
    .limit(1);

  return sub?.organizationId ?? null;
}
