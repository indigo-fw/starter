import type { BillingCheckoutKind } from '@/core-subscriptions/types/checkout';
import { runGuard } from '@/core/lib/module/module-hooks';
import type { db } from '@/server/db';
import type { DrizzleDBOrTx } from '@/server/db';

export type BillingPolicyClient =
  typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
export type TokenOperation = 'credit' | 'debit' | 'expire' | 'refund';
export interface CheckoutPolicyContext {
  kind: BillingCheckoutKind;
  /** Server-resolved checkout actor when available. Never supplied by request input. */
  userId?: string;
  tx?: DrizzleDBOrTx;
}

declare module '@/core/lib/module/module-hooks' {
  interface HookMap {
    'subscriptions.tokens.authorize': [
      orgId: string,
      operation: TokenOperation,
      tx: BillingPolicyClient,
    ];
    'subscriptions.checkout.authorize': [
      orgId: string,
      operation: 'checkout' | 'portal',
      context?: CheckoutPolicyContext,
    ];
  }
}

/** Runs inside the money transaction so a policy can lock its evidence until commit. */
export async function assertTokenOperationAllowed(
  orgId: string,
  operation: TokenOperation,
  tx: BillingPolicyClient
): Promise<void> {
  await runGuard('subscriptions.tokens.authorize', orgId, operation, tx);
}

/** Must pass before checkout, discount reservation or a charge-capable portal is created. */
export async function assertCheckoutAllowed(
  orgId: string,
  operation: 'checkout' | 'portal' = 'checkout',
  context?: CheckoutPolicyContext
): Promise<void> {
  if (context)
    await runGuard(
      'subscriptions.checkout.authorize',
      orgId,
      operation,
      context
    );
  else await runGuard('subscriptions.checkout.authorize', orgId, operation);
}
