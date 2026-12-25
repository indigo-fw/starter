import { saasBillingContinuity } from './finite-access';
import { sql } from 'drizzle-orm';
import {
  check,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

import { user } from '@/server/db/schema/auth';
import { organization } from '@/server/db/schema/organization';

/** Cancellation does not itself release collection ownership. No processor credentials are stored here. */
export const saasExistingCancellations = pgTable(
  'saas_existing_cancellations',
  {
    id: uuid('id').primaryKey(),
    continuityId: uuid('continuity_id')
      .notNull()
      .references(() => saasBillingContinuity.id, { onDelete: 'restrict' }),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
    evidenceSha256: varchar('evidence_sha256', { length: 64 }).notNull(),
    state: varchar('state', { length: 20 }).notNull().default('requested'),
    responseSha256: varchar('response_sha256', { length: 64 }),
    createdAt: timestamp('created_at', { mode: 'string', precision: 6 })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'string', precision: 6 })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('saas_existing_cancellations_hold_idx').on(t.continuityId),
    check(
      'saas_existing_cancellations_state_check',
      sql`${t.state} IN ('requested','pending','confirmed','review')`
    ),
    check(
      'saas_existing_cancellations_evidence_check',
      sql`${t.evidenceSha256} ~ '^[a-f0-9]{64}$' AND (${t.responseSha256} IS NULL OR ${t.responseSha256} ~ '^[a-f0-9]{64}$')`
    ),
  ]
);
