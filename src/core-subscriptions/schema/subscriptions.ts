import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

// Note: saasSubscriptionEvents and saasPaymentTransactions moved to @/core-payments/schema/payments
import { organization } from '@/server/db/schema/organization';

export { saasFinitePlanAccess, saasBillingContinuity } from './finite-access';
export { saasExistingCancellations } from './existing-billing';

// ─── saas_subscriptions ──────────────────────────────────────────────────────
// Tracks subscriptions per organization (provider-agnostic).

export const saasSubscriptions = pgTable(
  'saas_subscriptions',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    providerId: varchar('provider_id', { length: 50 })
      .notNull()
      .default('stripe'),
    providerCustomerId: text('provider_customer_id').notNull(),
    providerSubscriptionId: text('provider_subscription_id').unique(),
    providerPriceId: text('provider_price_id'),
    planId: varchar('plan_id', { length: 50 }).notNull().default('free'),
    /** Billing interval ('monthly' | 'quarterly' | 'yearly'), recorded at activation. Null on legacy rows. */
    interval: varchar('interval', { length: 10 }),
    status: varchar('status', { length: 30 }).notNull().default('active'),
    currentPeriodStart: timestamp('current_period_start'),
    currentPeriodEnd: timestamp('current_period_end'),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    trialEnd: timestamp('trial_end'),
    gracePeriodEndsAt: timestamp('grace_period_ends_at'),
    /**
     * Last token-grant claim key credited to this subscription:
     * 'YYYY-MM-DD' for a monthly drip, 'U:YYYY-MM-DD' for an upfront yearly
     * grant (encode/decode lives in token-grants.ts only). Written via an
     * atomic compare-and-set, so concurrent webhook + cron grant attempts
     * can never double-credit a period.
     */
    lastGrantPeriodKey: varchar('last_grant_period_key', { length: 20 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('saas_subscriptions_org_idx').on(t.organizationId),
    index('saas_subscriptions_status_org_idx').on(t.status, t.organizationId),
  ]
);

// ─── saas_discount_codes ─────────────────────────────────────────────────────
// Discount/coupon code definitions.

export const saasDiscountCodes = pgTable('saas_discount_codes', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  code: text('code').notNull().unique(),
  isActive: boolean('is_active').notNull().default(true),
  discountType: varchar('discount_type', { length: 30 }).notNull(), // percentage|fixed_price|trial|free_trial
  discountValue: integer('discount_value'), // percentage (0-100) or fixed price in cents
  trialDays: integer('trial_days'),
  trialPriceCents: integer('trial_price_cents'),
  /** Per-plan overrides: { planId: { type, value, trialDays?, trialPriceCents? } } */
  planSpecificDiscounts: jsonb('plan_specific_discounts'),
  maxUses: integer('max_uses'), // null = unlimited
  currentUses: integer('current_uses').notNull().default(0),
  maxUsesPerUser: integer('max_uses_per_user').notNull().default(1),
  validFrom: timestamp('valid_from'),
  validUntil: timestamp('valid_until'),
  /** Countdown hours after applying (time-limited offers) */
  timeLimitHours: integer('time_limit_hours'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// ─── saas_discount_usages ────────────────────────────────────────────────────
// Tracks per-user discount code usage.

export const saasDiscountUsages = pgTable('saas_discount_usages', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text('user_id').notNull(),
  discountCodeId: text('discount_code_id')
    .notNull()
    .references(() => saasDiscountCodes.id, { onDelete: 'cascade' }),
  planId: varchar('plan_id', { length: 50 }),
  appliedAt: timestamp('applied_at').notNull().defaultNow(),
  expiresAt: timestamp('expires_at'),
  usedAt: timestamp('used_at'),
  removedAt: timestamp('removed_at'),
  transactionId: text('transaction_id'),
});

// ─── saas_token_balances ────────────────────────────────────────────────────
// Per-organization token/credit balances for usage-based billing.
// Two buckets: `balance` holds permanent tokens (purchases, bonuses, refunds);
// `planBalance` holds the subscription allowance, which monthly grants top up
// and `resetBalanceOnGrant` may expire. Deductions spend planBalance first.

export const saasTokenBalances = pgTable('saas_token_balances', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  organizationId: text('organization_id')
    .notNull()
    .unique()
    .references(() => organization.id, { onDelete: 'cascade' }),
  /** Permanent bucket: purchased packs, bonuses, refunds, admin credits */
  balance: integer('balance').notNull().default(0),
  /** Expiring bucket: monthly subscription grants */
  planBalance: integer('plan_balance').notNull().default(0),
  planVersion: integer('plan_version').notNull().default(0),
  lifetimeAdded: integer('lifetime_added').notNull().default(0),
  lifetimeUsed: integer('lifetime_used').notNull().default(0),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// ─── saas_token_lots ────────────────────────────────────────────────────────
// Per-grant expiry lots. Only created when `BillingConfig.planTokenValidityMonths`
// is set: each subscription grant becomes a lot that expires N months after
// issuance. Deductions drain lots soonest-expiry-first; `plan_balance` on
// saas_token_balances stays the materialized sum of live lot remainders
// (plus any legacy lot-less plan tokens).

export const saasTokenLots = pgTable(
  'saas_token_lots',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    initialAmount: integer('initial_amount').notNull(),
    remaining: integer('remaining').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    metadata: jsonb('metadata'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('saas_token_lots_org_expiry_idx').on(t.organizationId, t.expiresAt),
  ]
);

// ─── saas_token_transactions ────────────────────────────────────────────────
// Ledger of every token credit/debit for auditability.

export const saasTokenTransactions = pgTable(
  'saas_token_transactions',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    reversesTransactionId: text('reverses_transaction_id').unique(),
    amount: integer('amount').notNull(), // positive = credit, negative = debit
    balanceAfter: integer('balance_after').notNull(),
    reason: varchar('reason', { length: 100 }).notNull(), // 'purchase', 'usage', 'refund', 'bonus', 'adjustment'
    metadata: jsonb('metadata'), // e.g. { feature: 'ai-generate', inputTokens: 500 }
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [index('saas_token_tx_org_idx').on(t.organizationId, t.createdAt)]
);

/** Durable payment-to-allowance receipt; insertion and credit commit together. */
export const saasSubscriptionPaymentGrants = pgTable(
  'saas_subscription_payment_grants',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    providerId: varchar('provider_id', { length: 50 }).notNull(),
    paymentReference: varchar('payment_reference', { length: 255 }).notNull(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    subscriptionId: text('subscription_id')
      .notNull()
      .references(() => saasSubscriptions.id, { onDelete: 'cascade' }),
    planId: varchar('plan_id', { length: 50 }).notNull(),
    interval: varchar('interval', { length: 10 }).notNull(),
    periodStart: timestamp('period_start').notNull(),
    periodEnd: timestamp('period_end').notNull(),
    amountCents: integer('amount_cents').notNull(),
    currency: varchar('currency', { length: 3 }).notNull(),
    paidAt: timestamp('paid_at').notNull(),
    tokenAmount: integer('token_amount').notNull(),
    tokenBucket: varchar('token_bucket', { length: 10 }).notNull(),
    ledgerId: text('ledger_id').unique(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('saas_subscription_payment_grants_receipt_idx').on(
      t.providerId,
      t.paymentReference
    ),
    index('saas_subscription_payment_grants_term_idx').on(
      t.subscriptionId,
      t.periodStart,
      t.periodEnd
    ),
  ]
);

// Durable customer checkout state is separate from payment and token ledger evidence.
export const saasSubscriptionCheckouts = pgTable(
  'saas_subscription_checkouts',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    providerId: varchar('provider_id', { length: 50 }).notNull(),
    kind: varchar('kind', { length: 20 }).notNull().default('subscription'),
    planId: varchar('plan_id', { length: 50 }),
    interval: varchar('interval', { length: 10 }),
    packId: varchar('pack_id', { length: 50 }),
    amountCents: integer('amount_cents'),
    currency: varchar('currency', { length: 3 }),
    status: varchar('status', { length: 20 }).notNull(),
    paymentStatus: varchar('payment_status', { length: 10 })
      .notNull()
      .default('unknown'),
    expectedAllowance: integer('expected_allowance').notNull().default(0),
    allowanceCredited: boolean('allowance_credited').notNull().default(false),
    subscriptionId: text('subscription_id').references(
      () => saasSubscriptions.id,
      { onDelete: 'set null' }
    ),
    discountUsageId: text('discount_usage_id').references(
      () => saasDiscountUsages.id,
      { onDelete: 'set null' }
    ),
    checkoutUrl: text('checkout_url'),
    providerReference: varchar('provider_reference', { length: 255 }),
    lastInspectionAt: timestamp('last_inspection_at'),
    lastInspectionState: varchar('last_inspection_state', { length: 20 }),
    processedAt: timestamp('processed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('saas_subscription_checkouts_discount_usage_idx').on(
      t.discountUsageId
    ),
    uniqueIndex('saas_subscription_checkouts_provider_ref_idx').on(
      t.providerId,
      t.providerReference
    ),
    check(
      'saas_subscription_checkouts_inspection_check',
      sql`(${t.lastInspectionAt} IS NULL AND ${t.lastInspectionState} IS NULL) OR (${t.lastInspectionAt} IS NOT NULL AND ${t.lastInspectionState} IS NOT NULL AND ${t.lastInspectionState} IN ('pending','unknown','accepted','failed','refunded','trial'))`
    ),
    index('saas_subscription_checkouts_org_idx').on(
      t.organizationId,
      t.createdAt
    ),
    uniqueIndex('saas_subscription_checkouts_pending_idx')
      .on(t.organizationId)
      .where(sql`${t.status} IN ('creating','pending','review')`),
    check(
      'saas_subscription_checkouts_status_check',
      sql`${t.status} IN ('creating','pending','fulfilled','review','failed','refunded')`
    ),
    check(
      'saas_subscription_checkouts_payment_check',
      sql`${t.paymentStatus} IN ('unknown','accepted','failed','refunded')`
    ),
    check(
      'saas_subscription_checkouts_interval_check',
      sql`${t.interval} IN ('monthly','quarterly','yearly')`
    ),
    check(
      'saas_subscription_checkouts_kind_check',
      sql`(${t.kind} = 'subscription' AND ${t.planId} IS NOT NULL AND ${t.interval} IS NOT NULL AND ${t.packId} IS NULL) OR (${t.kind} = 'token_pack' AND ${t.planId} IS NULL AND ${t.interval} IS NULL AND ${t.packId} IS NOT NULL AND ${t.amountCents} IS NOT NULL AND ${t.currency} IS NOT NULL AND ${t.amountCents} > 0 AND ${t.currency} ~ '^[a-z]{3}$' AND ${t.expectedAllowance} > 0)`
    ),
    check(
      'saas_subscription_checkouts_allowance_check',
      sql`${t.expectedAllowance} >= 0`
    ),
  ]
);

export const saasTokenPackReceipts = pgTable(
  'saas_token_pack_receipts',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id'),
    providerId: varchar('provider_id', { length: 50 }).notNull(),
    paymentReference: varchar('payment_reference', { length: 255 }).notNull(),
    checkoutId: uuid('checkout_id')
      .unique()
      .references(() => saasSubscriptionCheckouts.id, { onDelete: 'set null' }),
    packId: varchar('pack_id', { length: 50 }).notNull(),
    tokens: integer('tokens').notNull(),
    amountCents: integer('amount_cents').notNull(),
    currency: varchar('currency', { length: 3 }).notNull(),
    paidAt: timestamp('paid_at').notNull(),
    ledgerId: text('ledger_id')
      .unique()
      .references(() => saasTokenTransactions.id),
    refundedAt: timestamp('refunded_at'),
    refundLedgerId: text('refund_ledger_id')
      .unique()
      .references(() => saasTokenTransactions.id),
    refundedTokens: integer('refunded_tokens').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('saas_token_pack_receipts_provider_ref_idx').on(
      t.providerId,
      t.paymentReference
    ),
    index('saas_token_pack_receipts_org_idx').on(t.organizationId, t.createdAt),
    check(
      'saas_token_pack_receipts_ledger_check',
      sql`(${t.ledgerId} IS NOT NULL OR ${t.refundedAt} IS NOT NULL) AND (${t.refundLedgerId} IS NULL OR ${t.refundedAt} IS NOT NULL) AND (${t.refundedTokens} = 0 OR ${t.refundLedgerId} IS NOT NULL)`
    ),
    check(
      'saas_token_pack_receipts_amount_check',
      sql`${t.tokens} > 0 AND ${t.amountCents} > 0 AND ${t.currency} ~ '^[a-z]{3}$' AND ${t.refundedTokens} >= 0 AND ${t.refundedTokens} <= ${t.tokens}`
    ),
  ]
);
