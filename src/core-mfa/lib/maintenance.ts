import { type SQL, sql } from 'drizzle-orm';

import type { DrizzleDB } from '@/server/db';

// Only expired evidence, never credentials, import decisions or the proof throttle.
// Each page owns its locks for a single statement. A concurrent renewal either
// wins the lock or replaces the expired row after cleanup commits.
export async function pruneMfa(database: DrizzleDB) {
  const targets: [SQL, SQL][] = [
    [sql`public.indigo_mfa_pending`, sql`expires_at<=statement_timestamp()`],
    [sql`public.indigo_mfa_device`, sql`expires_at<=statement_timestamp()`],
    [
      sql`public.indigo_mfa_grant`,
      sql`(purpose='verified' AND issued_at<=statement_timestamp()-interval '24 hours') OR
        (purpose IN ('primary','replace') AND issued_at<=statement_timestamp()-interval '5 minutes')`,
    ],
    [
      sql`public.indigo_mfa_event`,
      sql`occurred_at<statement_timestamp()-interval '180 days'`,
    ],
  ];
  let count = 0;
  for (const [table, expired] of targets) {
    for (let page = 0; page < 50; page++) {
      const [row] = await database.execute<{ n: number }>(sql`
        WITH stale AS MATERIALIZED (
          SELECT ctid FROM ${table} WHERE ${expired} LIMIT 1000 FOR UPDATE SKIP LOCKED
        ), removed AS (
          DELETE FROM ${table} AS target USING stale WHERE target.ctid=stale.ctid RETURNING 1
        ) SELECT count(*)::int AS n FROM removed`);
      if (!row) throw new Error('Missing account security cleanup result');
      count += row.n;
      if (row.n < 1000) break;
    }
  }
  return count;
}
