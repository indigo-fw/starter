import { saasSubscriptionCheckouts as checkouts } from '../schema/subscriptions';
import type { BillingCheckoutKind } from '../types/checkout';
import { TRPCError } from '@trpc/server';
import { and, eq, isNull, or } from 'drizzle-orm';
import { z } from 'zod';

import { isDuplicateKeyError } from '@/core/crud/drizzle-utils';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { type DrizzleDBOrTx, db } from '@/server/db';

export const processorReference = z.string().regex(/^[a-zA-Z0-9_:-]{1,255}$/);
function mismatch(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Checkout requires processor reference or payment reconciliation',
  });
}

/** The verified session/order ID can arrive before creation returns. Never use a charge or delivery ID here. */
export async function bindCheckoutReference(
  scope: {
    id: string;
    organizationId: string;
    userId: string;
    providerId: string;
  } & (
    | { kind: BillingCheckoutKind.SUBSCRIPTION; packId?: never }
    | { kind: BillingCheckoutKind.TOKEN_PACK; packId: string }
  ),
  value: string | undefined,
  borrowed?: DrizzleDBOrTx
) {
  if (value === undefined) return;
  const reference = processorReference.safeParse(value);
  if (!reference.success) mismatch();
  try {
    const bind = async (tx: DrizzleDBOrTx) => {
      const [bound] = await tx
        .update(checkouts)
        .set({ providerReference: reference.data, updatedAt: new Date() })
        .where(
          and(
            eq(checkouts.id, scope.id),
            eq(checkouts.organizationId, scope.organizationId),
            eq(checkouts.providerId, scope.providerId),
            eq(checkouts.userId, scope.userId),
            eq(checkouts.kind, scope.kind),
            scope.packId === undefined
              ? undefined
              : eq(checkouts.packId, scope.packId),
            or(
              isNull(checkouts.providerReference),
              eq(checkouts.providerReference, reference.data)
            )
          )
        )
        .returning({ id: checkouts.id });
      if (!bound) mismatch();
    };
    if (borrowed) await bind(borrowed);
    else await withUserWrite(db, scope.userId, bind);
  } catch (error) {
    if (isDuplicateKeyError(error)) mismatch();
    throw error;
  }
}
