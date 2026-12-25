import { isNull, lte, or, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';

// Legacy imports can be published without a recorded date. A future date
// must still prevent public reads even when an editor selected Published.
export function publicationDue(column: PgColumn, now = new Date()) {
  return or(isNull(column), lte(column, now)) ?? sql`false`;
}
