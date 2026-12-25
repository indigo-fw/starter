import { user } from './auth';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * One provider verification attempt. Only the provider's own result moves it
 * to complete; a callback or client value never does. The level a completed
 * attempt granted is stored so a repeated callback can answer without asking
 * the provider again.
 */
export const ageVerificationAttempts = pgTable(
  'cms_age_verification_attempts',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    provider: varchar('provider', { length: 40 }).notNull(),
    /** Set once the provider created the session; null while creating. */
    sessionId: varchar('session_id', { length: 255 }),
    status: varchar('status', { length: 20 }).notNull().default('creating'),
    method: varchar('method', { length: 50 }),
    level: smallint('level'),
    expiresAt: timestamp('expires_at'),
    verifiedAt: timestamp('verified_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('cms_age_verification_session').on(t.provider, t.sessionId),
    index('cms_age_verification_user').on(t.userId, t.createdAt),
    check(
      'cms_age_verification_status',
      sql`${t.status} in ('creating','pending','in_progress','complete','fail','expired','error')`
    ),
    check(
      'cms_age_verification_level',
      sql`${t.level} is null or ${t.level} between 1 and 100`
    ),
    check(
      'cms_age_verification_complete',
      sql`${t.status} <> 'complete' or (${t.level} is not null and ${t.verifiedAt} is not null and ${t.sessionId} is not null)`
    ),
  ]
);

/** Highest verified age level per account. Upgrade-only (database trigger). */
export const userAgeLevels = pgTable(
  'cms_user_age_levels',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => user.id, { onDelete: 'cascade' }),
    level: smallint('level').notNull(),
    source: varchar('source', { length: 40 }).notNull(),
    verifiedAt: timestamp('verified_at').notNull(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [check('cms_user_age_level_range', sql`${t.level} between 1 and 100`)]
);
