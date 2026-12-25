import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';

import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';

// Observe the actual row version, including a change and reversal with identical
// timestamps. No row or account lock is held during the processor request.
export const rowRevision = sql<string>`encode(sha256(convert_to(jsonb_build_array(
  ${saasSubscriptions.id},${saasSubscriptions}.xmin::text,
  ${saasSubscriptions.providerId},${saasSubscriptions.providerSubscriptionId}
)::text,'UTF8')),'hex')`;

export function assertRevision(
  expected: string | null | undefined,
  actual: string | null
) {
  if (expected !== undefined && expected !== actual)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Subscription changed during processor lookup',
    });
}
