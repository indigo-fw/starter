import { and, eq } from 'drizzle-orm';

import type { PurchaseCaptureScope } from '@/core-payments/lib/purchase-attribution';
import { saasSubscriptionCheckouts as checkouts } from '@/core-subscriptions/schema/subscriptions';
import {
  CheckoutPaymentStatus,
  SubscriptionCheckoutStatus,
} from '@/core-subscriptions/types/checkout';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import type { DrizzleDBOrTx } from '@/server/db';
import { member } from '@/server/db/schema/organization';

assertServerRuntime();

/** Caller holds the actor fence. Checkout and current membership stay locked through capture. */
export async function authorizeCheckoutAnalyticsCapture(
  tx: DrizzleDBOrTx,
  scope: Readonly<PurchaseCaptureScope>
) {
  const [row] = await tx
    .select({ id: checkouts.id })
    .from(checkouts)
    .innerJoin(
      member,
      and(
        eq(member.organizationId, checkouts.organizationId),
        eq(member.userId, scope.userId)
      )
    )
    .where(
      and(
        eq(checkouts.id, scope.checkoutId),
        eq(checkouts.userId, scope.userId),
        eq(checkouts.organizationId, scope.organizationId),
        eq(checkouts.kind, scope.checkoutKind),
        eq(checkouts.status, SubscriptionCheckoutStatus.PENDING),
        eq(checkouts.paymentStatus, CheckoutPaymentStatus.UNKNOWN)
      )
    )
    .limit(1)
    .for('share');
  return !!row;
}
