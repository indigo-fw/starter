import { sql } from 'drizzle-orm';

import type { DrizzleDBOrTx } from '@/server/db';

export async function membershipTime(tx: DrizzleDBOrTx) {
  const [clock] = await tx.execute<{ ms: string }>(
    sql`SELECT floor(extract(epoch from clock_timestamp())*1000)::bigint::text AS ms LIMIT 1`
  );
  return new Date(Number(clock?.ms));
}
