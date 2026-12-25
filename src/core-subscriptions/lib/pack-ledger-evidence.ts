import { and, eq, isNull, sql } from 'drizzle-orm';

import {
  saasTokenTransactions as ledger,
  saasTokenPackReceipts as packs,
} from '@/core-subscriptions/schema/subscriptions';
import type { DrizzleDBOrTx } from '@/server/db';

// Caller owns the receipt lock and separately verifies checkout and customer.
export async function packLedgerMatches(
  tx: DrizzleDBOrTx,
  pack: typeof packs.$inferSelect
) {
  if (
    !pack.ledgerId ||
    pack.tokens <= 0 ||
    pack.refundedTokens < 0 ||
    pack.refundedTokens > pack.tokens ||
    (pack.refundedTokens === 0) !== (pack.refundLedgerId === null) ||
    (pack.refundedAt
      ? pack.refundedAt < pack.paidAt
      : pack.refundedTokens !== 0)
  )
    return false;
  const linked = async (
    id: string,
    reason: 'purchase' | 'refund',
    amount: number
  ) => {
    const evidence = {
      providerId: pack.providerId,
      paymentReference: pack.paymentReference,
      packId: pack.packId,
      ...(reason === 'purchase'
        ? { bucket: 'purchased' }
        : { planUsed: 0, purchasedUsed: -amount }),
    };
    const [row] = await tx
      .select({ id: ledger.id })
      .from(ledger)
      .where(
        and(
          eq(ledger.id, id),
          eq(ledger.reason, reason),
          eq(ledger.amount, amount),
          eq(ledger.organizationId, pack.organizationId),
          isNull(ledger.reversesTransactionId),
          sql`${ledger.metadata} @> ${JSON.stringify(evidence)}::jsonb`
        )
      )
      .limit(1)
      .for('share');
    return Boolean(row);
  };
  if (!(await linked(pack.ledgerId, 'purchase', pack.tokens))) return false;
  if (!pack.refundLedgerId) return true;
  if (!(await linked(pack.refundLedgerId, 'refund', -pack.refundedTokens)))
    return false;
  const [restored] = await tx
    .select({ id: ledger.id })
    .from(ledger)
    .where(eq(ledger.reversesTransactionId, pack.refundLedgerId))
    .limit(1)
    .for('share');
  return !restored;
}
