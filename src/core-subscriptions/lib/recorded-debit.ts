import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { saasTokenTransactions } from '@/core-subscriptions/schema/subscriptions';
import type { DrizzleDBOrTx } from '@/server/db';

/** What the caller knows about the operation that spent the tokens. */
export interface ExpectedDebit {
  reason: string;
  /** Every entry must stand in the receipt. An empty list proves nothing. */
  metadata: Record<string, string>;
  amount?: number;
}

export type RecordedDebit =
  /** No debit of this organization matches everything that is expected. */
  | { state: 'missing' }
  /** The debit was reversed, but the numbers of the reversal do not add up. */
  | { state: 'unreconciled' }
  | {
      state: 'proven';
      amount: number;
      reversal: { id: string; amount: number } | null;
    };

/**
 * Proves an original debit and its reversal from the ledger, never from current prices. It moves
 * no tokens and grants no permission: authorize the caller first. Lock the balance row of the
 * organization before the call, or a parallel refund can slip in after the answer.
 */
export async function readRecordedDebit(
  tx: DrizzleDBOrTx,
  orgId: string,
  debitId: string,
  expected: ExpectedDebit
): Promise<RecordedDebit> {
  const ledger = saasTokenTransactions;
  const [debit] = await tx
    .select()
    .from(ledger)
    .where(and(eq(ledger.id, debitId), eq(ledger.organizationId, orgId)))
    .limit(1)
    .for('share');
  const metadata = z.record(z.string(), z.unknown()).safeParse(debit?.metadata);
  const bound = Object.entries(expected.metadata);
  if (
    !debit ||
    debit.amount >= 0 ||
    debit.reversesTransactionId ||
    debit.reason !== expected.reason ||
    !metadata.success ||
    bound.length === 0 ||
    bound.some(([key, value]) => metadata.data[key] !== value) ||
    (expected.amount !== undefined && expected.amount !== -debit.amount)
  )
    return { state: 'missing' };
  const amount = -debit.amount;
  const [prior] = await tx
    .select()
    .from(ledger)
    .where(eq(ledger.reversesTransactionId, debitId))
    .limit(1);
  if (!prior) return { state: 'proven', amount, reversal: null };
  const proof = z
    .object({
      originalAmount: z.literal(amount),
      planRestored: z.number().int().nonnegative(),
      purchasedRestored: z.number().int().nonnegative(),
      expiredPlanAmount: z.number().int().nonnegative(),
    })
    .safeParse(prior.metadata);
  if (
    prior.organizationId !== orgId ||
    !proof.success ||
    proof.data.planRestored + proof.data.purchasedRestored !== prior.amount ||
    prior.amount + proof.data.expiredPlanAmount !== amount
  )
    return { state: 'unreconciled' };
  return {
    state: 'proven',
    amount,
    reversal: { id: prior.id, amount: prior.amount },
  };
}
