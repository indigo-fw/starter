import { type SQL, and, desc, eq, gt, max, min, sql } from 'drizzle-orm';

import type { DbClient } from '@/server/db';
import {
  oauthAccessToken,
  oauthApplication,
  oauthConsent,
} from '@/server/db/schema/auth';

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

/** Applications that can still act for the account. The name was chosen by the application. */
export async function listAgentAccess(db: DbClient, userId: string) {
  const renewed = max(oauthAccessToken.createdAt);
  return db
    .select({
      clientId: oauthApplication.clientId,
      name: oauthApplication.name,
      allowedAt: min(oauthConsent.createdAt),
      renewedAt: renewed,
    })
    .from(oauthAccessToken)
    .innerJoin(
      oauthApplication,
      eq(oauthApplication.clientId, oauthAccessToken.clientId)
    )
    .leftJoin(
      oauthConsent,
      and(
        eq(oauthConsent.clientId, oauthAccessToken.clientId),
        eq(oauthConsent.userId, userId)
      )
    )
    .where(
      and(
        eq(oauthAccessToken.userId, userId),
        gt(
          sql`greatest(${oauthAccessToken.refreshTokenExpiresAt},${oauthAccessToken.accessTokenExpiresAt})`,
          sql`timezone('UTC',clock_timestamp())`
        )
      )
    )
    .groupBy(oauthApplication.clientId, oauthApplication.name)
    .orderBy(desc(renewed), oauthApplication.clientId)
    .limit(50);
}

/** Ends one application of one account. False when it had no access. */
export async function revokeAgent(
  db: DbClient,
  userId: string,
  clientId: string
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(oauthAccessToken)
      .where(
        and(
          eq(oauthAccessToken.userId, userId),
          eq(oauthAccessToken.clientId, clientId)
        )
      )
      .returning({ id: oauthAccessToken.id });
    await tx
      .delete(oauthConsent)
      .where(
        and(
          eq(oauthConsent.userId, userId),
          eq(oauthConsent.clientId, clientId)
        )
      );
    return removed.length > 0;
  });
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
