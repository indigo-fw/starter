import { user } from './auth';
import { sql } from 'drizzle-orm';
import {
  check,
  pgTable,
  primaryKey,
  text,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Which registered sites of this deployment an account has used. One account
 * and one wallet serve every site; a membership row is created on first
 * authenticated visit and never duplicates the user.
 */
export const siteMembers = pgTable(
  'cms_site_members',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    siteId: varchar('site_id', { length: 40 }).notNull(),
    firstSeenAt: timestamp('first_seen_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.siteId] }),
    check('cms_site_member_site', sql`${t.siteId} ~ '^[a-z][a-z0-9-]{1,39}$'`),
  ]
);
