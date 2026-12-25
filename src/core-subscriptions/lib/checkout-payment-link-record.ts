import { pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

/** Owned SQL keeps the existing ORM checkout and grant snapshots immutable. */
export const subscriptionCheckoutPaymentLinks = pgTable(
  'saas_subscription_checkout_payment_links',
  {
    checkoutId: uuid('checkout_id').primaryKey(),
    paymentGrantId: text('payment_grant_id').notNull(),
    organizationId: text('organization_id').notNull(),
    providerId: varchar('provider_id', { length: 50 }).notNull(),
    subscriptionId: text('subscription_id').notNull(),
    checkoutKind: varchar('checkout_kind', { length: 20 }).notNull(),
    providerCheckoutReference: varchar('provider_checkout_reference', {
      length: 255,
    }).notNull(),
    receiptSha256: varchar('receipt_sha256', { length: 64 }).notNull(),
    createdAt: timestamp('created_at').notNull(),
  }
);
