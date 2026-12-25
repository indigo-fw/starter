import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';

// Survives account erasure so an old worker cannot resurrect this identity.
export const userWriteFences = pgTable('cms_user_write_fences', {
  userId: text('user_id').primaryKey(),
  blockedAt: timestamp('blocked_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  // Only runtime erasure sets this. Imported holds and older fences stay unclassified.
  erasureMode: text('erasure_mode').$type<'full' | 'pseudonymize'>(),
});
