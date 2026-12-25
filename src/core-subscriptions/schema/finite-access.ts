import { sql } from 'drizzle-orm';
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

import { user } from '@/server/db/schema/auth';
import { organization } from '@/server/db/schema/organization';

/** Observed or promotional access is deliberately separate from paid subscription receipts. */
export const saasFinitePlanAccess = pgTable(
  'saas_finite_plan_access',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
    sourceKey: varchar('source_key', { length: 96 }).notNull(),
    planId: varchar('plan_id', { length: 50 }).notNull(),
    state: varchar('state', { length: 20 }).notNull().default('staged'),
    validFrom: timestamp('valid_from', {
      mode: 'string',
      precision: 6,
    }).notNull(),
    validUntil: timestamp('valid_until', {
      mode: 'string',
      precision: 6,
    }).notNull(),
    reviewAfter: timestamp('review_after', { mode: 'string', precision: 6 }),
    observedAt: timestamp('observed_at', {
      mode: 'string',
      precision: 6,
    }).notNull(),
    evidenceSha256: varchar('evidence_sha256', { length: 64 }).notNull(),
    enabledAt: timestamp('enabled_at', { mode: 'string', precision: 6 }),
    endedAt: timestamp('ended_at', { mode: 'string', precision: 6 }),
    endEvidenceSha256: varchar('end_evidence_sha256', { length: 64 }),
    nativeSuccessorAt: timestamp('native_successor_at', {
      mode: 'string',
      precision: 6,
    }),
    nativeSuccessorId: uuid('native_successor_id'),
    createdAt: timestamp('created_at', { mode: 'string', precision: 6 })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('saas_finite_access_source_idx').on(
      t.organizationId,
      t.sourceKey
    ),
    uniqueIndex('saas_finite_access_current_idx')
      .on(t.organizationId)
      .where(sql`${t.state} IN ('staged','enabled')`),
    index('saas_finite_access_owner_idx').on(t.userId, t.id),
    check(
      'saas_finite_access_successor_check',
      sql`(${t.nativeSuccessorAt} IS NULL) = (${t.nativeSuccessorId} IS NULL)`
    ),
    check(
      'saas_finite_access_period_check',
      sql`${t.validUntil} > ${t.validFrom} AND ${t.observedAt} < ${t.validUntil} AND (${t.reviewAfter} IS NULL OR (${t.reviewAfter} > ${t.validFrom} AND ${t.reviewAfter} <= ${t.validUntil}))`
    ),
    check(
      'saas_finite_access_evidence_check',
      sql`${t.evidenceSha256} ~ '^[a-f0-9]{64}$' AND (${t.endEvidenceSha256} IS NULL OR ${t.endEvidenceSha256} ~ '^[a-f0-9]{64}$')`
    ),
    check(
      'saas_finite_access_state_check',
      sql`(${t.state}='staged' AND ${t.enabledAt} IS NULL AND ${t.endedAt} IS NULL AND ${t.endEvidenceSha256} IS NULL AND ${t.userId} IS NOT NULL) OR (${t.state}='enabled' AND ${t.enabledAt} IS NOT NULL AND ${t.endedAt} IS NULL AND ${t.endEvidenceSha256} IS NULL AND ${t.userId} IS NOT NULL) OR (${t.state} IN ('revoked','superseded') AND ${t.endedAt} IS NOT NULL AND ${t.endEvidenceSha256} IS NOT NULL)`
    ),
  ]
);

/** Collection ownership outlives feature access. Expiry or erasure never releases a biller. */
export const saasBillingContinuity = pgTable(
  'saas_billing_continuity',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
    sourceKey: varchar('source_key', { length: 96 }).notNull(),
    state: varchar('state', { length: 20 }).notNull().default('held'),
    evidenceSha256: varchar('evidence_sha256', { length: 64 }).notNull(),
    releasedAt: timestamp('released_at', { mode: 'string', precision: 6 }),
    releaseEvidenceSha256: varchar('release_evidence_sha256', { length: 64 }),
    createdAt: timestamp('created_at', { mode: 'string', precision: 6 })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('saas_billing_continuity_source_idx').on(
      t.organizationId,
      t.sourceKey
    ),
    index('saas_billing_continuity_owner_idx').on(t.userId, t.id),
    index('saas_billing_continuity_held_idx')
      .on(t.organizationId)
      .where(sql`${t.state}='held'`),
    check(
      'saas_billing_continuity_state_check',
      sql`(${t.state}='held' AND ${t.releasedAt} IS NULL AND ${t.releaseEvidenceSha256} IS NULL) OR (${t.state}='released' AND ${t.releasedAt} IS NOT NULL AND ${t.releaseEvidenceSha256} IS NOT NULL AND ${t.releaseEvidenceSha256} ~ '^[a-f0-9]{64}$')`
    ),
    check(
      'saas_billing_continuity_evidence_check',
      sql`${t.evidenceSha256} ~ '^[a-f0-9]{64}$'`
    ),
  ]
);
