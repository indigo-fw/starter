import { pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

export type PurchaseDeliveryState =
  'pending' | 'sending' | 'submitted' | 'rejected' | 'uncertain' | 'cancelled';

/** The owned migration registers this table without changing ORM snapshots. */
export const purchaseDeliveries = pgTable('saas_purchase_deliveries', {
  transactionId: varchar('transaction_id', { length: 64 }).primaryKey(),
  deploymentId: uuid('deployment_id').notNull(),
  captureId: uuid('capture_id').unique(),
  financialDigest: varchar('financial_digest', { length: 64 }).notNull(),
  state: varchar('state', { length: 12 })
    .$type<PurchaseDeliveryState>()
    .notNull(),
  readyAt: timestamp('ready_at').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  attemptId: uuid('attempt_id'),
  attemptStartedAt: timestamp('attempt_started_at'),
  finishedAt: timestamp('finished_at'),
});

/** One irreversible analytics correction attempt per submitted purchase. */
export const purchaseRefundReviews = pgTable('saas_purchase_refund_reviews', {
  transactionId: varchar('transaction_id', { length: 64 }).primaryKey(),
  state: varchar('state', { length: 12 })
    .$type<'uncertain' | 'submitted' | 'rejected' | 'cancelled'>()
    .notNull(),
  reservedAt: timestamp('reserved_at').notNull(),
  finishedAt: timestamp('finished_at'),
});
