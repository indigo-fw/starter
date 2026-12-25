import { denied, verifyCheckoutSession } from './checkout-session';
import { cancelExistingMembership } from './existing-billing';
import type {
  ExistingBillerAdapter,
  existingBillingScope,
} from './existing-billing-contract';
import type { z } from 'zod';

import type { DrizzleDB } from '@/server/db';

/** Browser callers must echo the display scope. Session authority always comes from the authenticated request. */
export async function cancelExistingMembershipFromBrowser(
  database: DrizzleDB,
  scope: z.infer<typeof existingBillingScope>,
  input: { account: string; browserId: string; requestId: string },
  sessionId: string,
  adapter: ExistingBillerAdapter
) {
  if (
    !sessionId ||
    input.account !== scope.organizationId ||
    input.browserId !== sessionId
  )
    denied();
  return cancelExistingMembership(
    database,
    scope,
    input.requestId,
    adapter,
    (tx) =>
      verifyCheckoutSession(tx, scope.organizationId, scope.userId, sessionId)
  );
}
