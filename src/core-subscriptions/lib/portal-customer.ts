import { saasSubscriptions as subscriptions } from '../schema/subscriptions';
import { getBillingSubscription } from './subscription-access';
import { TRPCError } from '@trpc/server';
import { and, eq, ne } from 'drizzle-orm';

import type { DrizzleDBOrTx } from '@/server/db';

function unavailable(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Billing customer unavailable. Refresh billing to check its status.',
  });
}

/** Match the exact retained account displayed in billing, even for an expired term. */
export async function portalCustomer(
  tx: DrizzleDBOrTx,
  org: string,
  providerId: string
) {
  const sub = await getBillingSubscription(org, undefined, new Date(), { tx });
  if (
    !sub ||
    sub.providerId !== providerId ||
    !/^[a-zA-Z0-9_:-]{1,255}$/.test(sub.providerCustomerId)
  )
    unavailable();
  const [other] = await tx
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.providerId, providerId),
        eq(subscriptions.providerCustomerId, sub.providerCustomerId),
        ne(subscriptions.organizationId, org)
      )
    )
    .limit(1);
  if (other) unavailable();
  return sub.providerCustomerId;
}
