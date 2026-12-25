import { sql } from 'drizzle-orm';

import type { DbClient } from '@/server/db';

/**
 * Counts wallets whose balance does not match their ledger. Reads only. Checked are the
 * wallets that changed since `since`.
 *
 * A ledger row carries the start time of its transaction, so of two simultaneous changes the
 * later one can look older. That is why any of the last five entries may match.
 */
export async function auditTokenWallets(
  db: DbClient,
  since: Date
): Promise<{ checked: number; mismatched: number }> {
  const [row] = await db.execute<{ checked: number; mismatched: number }>(sql`
    SELECT count(*)::int AS checked,
      (count(*) FILTER (WHERE NOT EXISTS(
        SELECT 1 FROM (SELECT t.balance_after FROM saas_token_transactions t
          WHERE t.organization_id=b.organization_id ORDER BY t.created_at DESC LIMIT 5) AS last
        WHERE last.balance_after=b.balance+b.plan_balance)))::int AS mismatched
    FROM saas_token_balances b
    WHERE b.updated_at>${since.toISOString()}
      AND EXISTS(SELECT 1 FROM saas_token_transactions t WHERE t.organization_id=b.organization_id)`);
  return row ?? { checked: 0, mismatched: 0 };
}
