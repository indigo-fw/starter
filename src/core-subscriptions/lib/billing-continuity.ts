import { TRPCError } from '@trpc/server';

import { hasBillingContinuityHold } from '@/core-subscriptions/lib/finite-access';
import { BillingCheckoutKind } from '@/core-subscriptions/types/checkout';
import { registerHook } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';

/** Startup only registers policy. It never reads accounts, grants access or authorizes a provider. */
export function registerBillingContinuityPolicy() {
  return registerHook(
    'subscriptions.checkout.authorize',
    async (orgId, operation, context) => {
      const kind = context?.kind ?? BillingCheckoutKind.SUBSCRIPTION;
      if (
        kind !== BillingCheckoutKind.SUBSCRIPTION &&
        kind !== BillingCheckoutKind.TOKEN_PACK
      )
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Invalid billing checkout kind',
        });
      if (operation !== 'portal' && kind === BillingCheckoutKind.TOKEN_PACK)
        return;
      const held = context?.tx
        ? await hasBillingContinuityHold(context.tx, orgId)
        : await db.transaction((tx) => hasBillingContinuityHold(tx, orgId));
      if (held)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'Your existing subscription billing needs reconciliation before another subscription or billing portal can be opened.',
        });
    },
    { id: 'core-subscriptions.billing-continuity.authorize' }
  );
}
