import { pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

export const checkoutAnalyticsOrigins = pgTable(
  'saas_checkout_analytics_origins',
  {
    id: uuid('id').primaryKey(),
    deploymentId: uuid('deployment_id').notNull(),
    siteId: uuid('site_id').notNull(),
    registeredSiteKey: varchar('registered_site_key', { length: 40 }),
    requestOrigin: varchar('request_origin', { length: 200 }).notNull(),
    measurementId: varchar('measurement_id', { length: 22 }).notNull(),
    userId: text('user_id').notNull(),
    organizationId: text('organization_id').notNull(),
    checkoutKind: varchar('checkout_kind', { length: 20 }).notNull(),
    checkoutId: uuid('checkout_id').notNull(),
    createdAt: timestamp('created_at').notNull(),
  }
);

/** Module-owned payment SQL installs this storage outside ordinary ORM snapshots. */
export const purchaseAnalyticsConsents = pgTable(
  'saas_purchase_analytics_consents',
  {
    id: uuid('id').primaryKey(),
    deploymentId: uuid('deployment_id').notNull(),
    siteId: uuid('site_id').notNull(),
    userId: text('user_id').notNull(),
    measurementId: varchar('measurement_id', { length: 22 }).notNull(),
    revision: uuid('revision').notNull(),
    lastCommandId: uuid('last_command_id').notNull(),
    commandSha256: varchar('command_sha256', { length: 64 }).notNull(),
    status: varchar('status', { length: 10 })
      .$type<'granted' | 'denied'>()
      .notNull(),
    policySha256: varchar('policy_sha256', { length: 64 }).notNull(),
    decidedAt: timestamp('decided_at').notNull(),
  }
);
export const purchaseAttributions = pgTable('saas_purchase_attributions', {
  id: uuid('id').primaryKey(),
  deploymentId: uuid('deployment_id').notNull(),
  siteId: uuid('site_id').notNull(),
  userId: text('user_id').notNull(),
  organizationId: text('organization_id').notNull(),
  measurementId: varchar('measurement_id', { length: 22 }).notNull(),
  checkoutKind: varchar('checkout_kind', { length: 20 }).notNull(),
  checkoutId: uuid('checkout_id').notNull(),
  consentId: uuid('consent_id').notNull(),
  consentRevision: uuid('consent_revision').notNull(),
  policySha256: varchar('policy_sha256', { length: 64 }).notNull(),
  clientId: varchar('client_id', { length: 41 }).notNull(),
  sessionId: varchar('session_id', { length: 16 }).notNull(),
  capturedAt: timestamp('captured_at').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  nativePaymentId: uuid('native_payment_id'),
  paymentKind: varchar('payment_kind', { length: 20 }),
  boundAt: timestamp('bound_at'),
});
