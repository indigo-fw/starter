import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';

// No cascading FK: failed publication must remain discoverable after account cleanup.
export const privateBlobClaims = pgTable(
  'cms_private_blob_claims',
  {
    userId: text('user_id').notNull(),
    scope: varchar('scope', { length: 64 }).notNull(),
    key: varchar('key', { length: 64 }).notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.scope, t.key] }),
    index('private_blob_claim_key_idx').on(t.key),
  ]
);
