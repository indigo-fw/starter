import { type SQL, eq, sql } from 'drizzle-orm';

import type { DbClient } from '@/server/db';
import { oauthAccessToken } from '@/server/db/schema/auth';

/**
 * Ends every agent the account has allowed. Call it wherever all other sessions of the account
 * end: an agent token renews itself and would outlive a new password.
 */
export async function revokeAgentTokens(
  db: DbClient,
  userId: string
): Promise<void> {
  await db.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
}

/**
 * Removes tokens nobody can renew, and clients that registered but were never allowed by
 * anybody. Registration is open, so both tables would otherwise only grow.
 */
export async function pruneAgentAccess(db: DbClient): Promise<void> {
  const targets: [SQL, SQL][] = [
    [
      sql`oauth_access_token`,
      sql`refresh_token_expires_at<timezone('UTC',clock_timestamp())
        AND access_token_expires_at<timezone('UTC',clock_timestamp())`,
    ],
    [
      sql`oauth_application`,
      sql`created_at<timezone('UTC',clock_timestamp())-interval '7 days'
        AND disabled IS NOT TRUE
        AND NOT EXISTS(SELECT 1 FROM oauth_access_token a WHERE a.client_id=oauth_application.client_id)
        AND NOT EXISTS(SELECT 1 FROM oauth_consent c WHERE c.client_id=oauth_application.client_id)`,
    ],
  ];
  for (const [table, unused] of targets)
    for (let page = 0; page < 50; page++) {
      const [row] = await db.execute<{ n: number }>(sql`
        WITH stale AS MATERIALIZED (SELECT id FROM ${table} WHERE ${unused} LIMIT 1000),
        removed AS (DELETE FROM ${table} AS target USING stale WHERE target.id=stale.id RETURNING 1)
        SELECT count(*)::int AS n FROM removed`);
      if (!row || row.n < 1000) break;
    }
}
