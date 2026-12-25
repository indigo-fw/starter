/**
 * Transaction service — abstracts all saasPaymentTransactions access.
 *
 * Sibling modules (subscriptions, affiliates, crypto) should use these
 * functions instead of importing the schema directly. This keeps the
 * table structure as an internal detail of core-payments.
 */
import { TRPCError } from '@trpc/server';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';

import {
  isPrimaryBiller,
  isTestPayment,
  nowPaymentsConfig,
  nowPaymentsConfigured,
  paymentMark,
  paymentMode,
} from '@/core-payments/lib/payment-mode';
import {
  type ProviderCheck,
  type ProviderCheckFn,
  type ProviderCheckResult,
  type ProviderCheckStatus,
  fulfilRecoveredPayment,
  reconcileStalePendingTransactions,
} from '@/core-payments/lib/reconciliation-service';
import {
  saasPaymentTransactions,
  saasSubscriptionEvents,
} from '@/core-payments/schema/payments';
import { TransactionStatus } from '@/core-payments/types/payment';
import { personalErasureRequestedAt } from '@/core/lib/analytics/personal-erasure';
import { createLogger } from '@/core/lib/infra/logger';
import { paymentCurrency } from '@/core/lib/payment-currency';
import { db } from '@/server/db';
import { organization } from '@/server/db/schema/organization';

const log = createLogger('transaction-service');

// ─── Types ──────────────────────────────────────────────────────────────────

export interface CreateTransactionParams {
  organizationId: string;
  providerId: string;
  amountCents: number;
  currency?: string;
  status?: TransactionStatus;
  planId?: string | null;
  interval?: 'monthly' | 'quarterly' | 'yearly' | null;
  discountCodeId?: string | null;
  discountAmountCents?: number;
  metadata?: Record<string, unknown> | null;
}

export interface TransactionRow {
  id: string;
  organizationId: string;
  providerId: string;
  providerTxId: string | null;
  amountCents: number;
  currency: string;
  status: string;
  planId: string | null;
  interval: string | null;
  discountCodeId: string | null;
  discountAmountCents: number;
  rawRequest: unknown;
  rawResponse: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface RecentTransactionRow {
  id: string;
  organizationId: string;
  orgName: string | null;
  providerId: string;
  amountCents: number;
  currency: string;
  status: string;
  planId: string | null;
  interval: string | null;
  createdAt: Date;
  /** Paid in test mode, so no money moved. */
  test: boolean;
}

// ─── Raw insert (for seeds / migrations) ───────────────────────────────────

export interface RawTransactionValues {
  id?: string;
  organizationId: string;
  userId?: string | null;
  providerId: string;
  providerTxId?: string | null;
  amountCents: number;
  currency?: string;
  status?: string;
  planId?: string | null;
  interval?: string | null;
  discountCodeId?: string | null;
  discountAmountCents?: number;
  rawRequest?: unknown;
  rawResponse?: unknown;
  transactionType?: 'payment' | 'authorization' | 'capture' | 'refund' | 'void';
  paymentIntentId?: string | null;
  paymentMethodId?: string | null;
  authorizedAmountCents?: number | null;
  capturedAmountCents?: number | null;
  authorizationExpiresAt?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * Insert a transaction with explicit values (including id/timestamps).
 * Used by seeds and migrations — sibling modules should use this instead
 * of importing saasPaymentTransactions schema directly.
 */
export async function insertRawTransaction(
  values: RawTransactionValues
): Promise<void> {
  await db.insert(saasPaymentTransactions).values({
    id: values.id,
    organizationId: values.organizationId,
    userId: values.userId ?? null,
    providerId: values.providerId,
    providerTxId: values.providerTxId ?? null,
    amountCents: values.amountCents,
    currency: values.currency ?? 'usd',
    status: values.status ?? 'pending',
    planId: values.planId ?? null,
    interval: values.interval ?? null,
    discountCodeId: values.discountCodeId ?? null,
    discountAmountCents: values.discountAmountCents ?? 0,
    rawRequest: values.rawRequest ?? null,
    rawResponse: values.rawResponse ?? null,
    transactionType: values.transactionType ?? 'payment',
    paymentIntentId: values.paymentIntentId ?? null,
    paymentMethodId: values.paymentMethodId ?? null,
    authorizedAmountCents: values.authorizedAmountCents ?? null,
    capturedAmountCents: values.capturedAmountCents ?? null,
    authorizationExpiresAt: values.authorizationExpiresAt ?? null,
    createdAt: values.createdAt,
    updatedAt: values.updatedAt,
  });
}

// ─── CRUD ───────────────────────────────────────────────────────────────────

/** A test payment says so in its own row, so later settings cannot turn it into revenue. */
function markedRequest(metadata?: Record<string, unknown> | null) {
  const mark = paymentMark();
  return metadata || mark.test ? { ...metadata, ...mark } : null;
}

export async function createTransaction(
  params: CreateTransactionParams
): Promise<string> {
  const [tx] = await db
    .insert(saasPaymentTransactions)
    .values({
      organizationId: params.organizationId,
      providerId: params.providerId,
      amountCents: params.amountCents,
      currency: params.currency ?? 'usd',
      status: params.status ?? TransactionStatus.PENDING,
      planId: params.planId ?? null,
      interval: params.interval ?? null,
      discountCodeId: params.discountCodeId ?? null,
      discountAmountCents: params.discountAmountCents ?? 0,
      rawRequest: markedRequest(params.metadata),
    })
    .returning({ id: saasPaymentTransactions.id });

  return tx!.id;
}

export async function updateTransactionProvider(
  id: string,
  providerTxId: string,
  rawResponse: Record<string, unknown>
): Promise<void> {
  await db
    .update(saasPaymentTransactions)
    .set({ providerTxId, rawResponse, updatedAt: new Date() })
    .where(eq(saasPaymentTransactions.id, id));
}

/**
 * Set a transaction's status, optionally as a compare-and-set.
 *
 * Provider webhooks arrive out of order and get redelivered, so a status
 * write that ignores the current row lets a late `failed` IPN flip a paid
 * transaction back to FAILED, or a second `finished` activate twice. Pass
 * `allowedFrom` to only transition from those statuses; the boolean tells the
 * caller whether *this* call won the transition (false = someone else already
 * moved the row, or it was in a state the transition doesn't apply to), so
 * fulfilment runs exactly once. Omitting `allowedFrom` keeps the plain
 * unconditional write (Stripe's handler relies on it).
 */
export async function updateTransactionStatus(
  id: string,
  status: TransactionStatus,
  rawResponse?: Record<string, unknown>,
  allowedFrom?: TransactionStatus[]
): Promise<boolean> {
  const conditions = [eq(saasPaymentTransactions.id, id)];
  if (allowedFrom && allowedFrom.length > 0) {
    conditions.push(inArray(saasPaymentTransactions.status, allowedFrom));
  }

  const updated = await db
    .update(saasPaymentTransactions)
    .set({
      status,
      ...(rawResponse && { rawResponse }),
      updatedAt: new Date(),
    })
    .where(and(...conditions))
    .returning({ id: saasPaymentTransactions.id });

  return updated.length > 0;
}

export async function getTransaction(
  id: string
): Promise<TransactionRow | null> {
  const [tx] = await db
    .select()
    .from(saasPaymentTransactions)
    .where(eq(saasPaymentTransactions.id, id))
    .limit(1);

  return (tx as TransactionRow | undefined) ?? null;
}

// ─── Queries (for billing admin stats) ──────────────────────────────────────

function reportRange(from?: string, to?: string) {
  const conditions = [];
  if (from)
    conditions.push(
      sql`${saasPaymentTransactions.createdAt} >= ${from}::timestamp`
    );
  if (to)
    conditions.push(
      sql`${saasPaymentTransactions.createdAt} <= ${to}::timestamp`
    );
  return conditions;
}
const reportCurrency = sql<string>`lower(${saasPaymentTransactions.currency})`;
function reportAmount(raw: unknown) {
  const amount = Number(raw);
  if (!Number.isSafeInteger(amount))
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Payment reporting limit exceeded',
    });
  return amount;
}
/** Test payments stay visible in the list and out of every sum. */
const realPayment = sql`${saasPaymentTransactions.rawRequest}->>'test' IS DISTINCT FROM 'true'`;
function paymentRows(status: string, from?: string, to?: string) {
  return and(
    eq(saasPaymentTransactions.status, status),
    eq(saasPaymentTransactions.transactionType, 'payment'),
    realPayment,
    ...reportRange(from, to)
  );
}
export async function getTransactionRevenue(
  status: string,
  from?: string,
  to?: string
) {
  const rows = await db
    .select({
      currency: reportCurrency,
      total: sql<string>`sum(${saasPaymentTransactions.amountCents})`,
    })
    .from(saasPaymentTransactions)
    .where(paymentRows(status, from, to))
    .groupBy(reportCurrency)
    .orderBy(reportCurrency)
    .limit(257);
  if (rows.length > 256)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Too many currencies to report',
    });
  return rows.map((row) => ({
    currency: paymentCurrency(row.currency),
    cents: reportAmount(row.total),
  }));
}

export async function getRecentTransactionsWithOrg(
  limit: number,
  from?: string,
  to?: string
): Promise<RecentTransactionRow[]> {
  const rows = await db
    .select({
      id: saasPaymentTransactions.id,
      organizationId: saasPaymentTransactions.organizationId,
      orgName: sql<
        string | null
      >`CASE WHEN ${personalErasureRequestedAt(saasPaymentTransactions.organizationId)} IS NOT NULL THEN NULL ELSE ${organization.name} END`,
      providerId: saasPaymentTransactions.providerId,
      amountCents: saasPaymentTransactions.amountCents,
      currency: saasPaymentTransactions.currency,
      status: saasPaymentTransactions.status,
      planId: saasPaymentTransactions.planId,
      interval: saasPaymentTransactions.interval,
      createdAt: saasPaymentTransactions.createdAt,
      test: sql<boolean>`NOT (${realPayment})`,
    })
    .from(saasPaymentTransactions)
    .leftJoin(
      organization,
      eq(saasPaymentTransactions.organizationId, organization.id)
    )
    .where(and(...reportRange(from, to)))
    .orderBy(
      desc(saasPaymentTransactions.createdAt),
      desc(saasPaymentTransactions.id)
    )
    .limit(limit);

  return rows;
}

export async function getRevenueOverTime(from?: string, to?: string) {
  const day = sql<string>`to_char(${saasPaymentTransactions.createdAt}, 'YYYY-MM-DD')`;
  const rows = await db
    .select({
      date: day,
      currency: reportCurrency,
      revenue: sql<string>`sum(${saasPaymentTransactions.amountCents})`,
      count: sql<string>`count(*)`,
    })
    .from(saasPaymentTransactions)
    .where(paymentRows(TransactionStatus.SUCCESSFUL, from, to))
    .groupBy(day, reportCurrency)
    .orderBy(day, reportCurrency)
    .limit(10001);
  if (rows.length > 10000)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Choose a shorter payment reporting period',
    });
  return rows.map((row) => ({
    date: row.date,
    currency: paymentCurrency(row.currency),
    revenue: reportAmount(row.revenue),
    count: reportAmount(row.count),
  }));
}

// ─── Revenue by users (for affiliates) ──────────────────────────────────────

export async function getRevenueByUsers(
  userIds: string[]
): Promise<Map<string, { totalRevenueCents: number }>> {
  if (userIds.length === 0) return new Map();

  const rows = await db
    .select({
      userId: saasPaymentTransactions.userId,
      total:
        sql<number>`coalesce(sum(${saasPaymentTransactions.amountCents}), 0)`.as(
          'total'
        ),
    })
    .from(saasPaymentTransactions)
    .where(
      and(
        inArray(saasPaymentTransactions.userId, userIds),
        eq(saasPaymentTransactions.status, 'successful'),
        realPayment
      )
    )
    .groupBy(saasPaymentTransactions.userId);

  const result = new Map<string, { totalRevenueCents: number }>();
  for (const row of rows) {
    if (row.userId) {
      result.set(row.userId, { totalRevenueCents: Number(row.total) });
    }
  }
  return result;
}

// ─── Auth / Capture / Void ──────────────────────────────────────────────────

export async function createAuthorizationTransaction(params: {
  organizationId: string;
  providerId: string;
  providerTxId: string;
  authorizedAmountCents: number;
  currency?: string;
  paymentMethodId?: string;
  paymentIntentId?: string;
  authorizationExpiresAt?: Date;
  metadata?: Record<string, unknown>;
}): Promise<string> {
  const [tx] = await db
    .insert(saasPaymentTransactions)
    .values({
      organizationId: params.organizationId,
      providerId: params.providerId,
      providerTxId: params.providerTxId,
      amountCents: params.authorizedAmountCents,
      authorizedAmountCents: params.authorizedAmountCents,
      currency: params.currency ?? 'usd',
      status: TransactionStatus.AUTHORIZED,
      transactionType: 'authorization',
      paymentIntentId: params.paymentIntentId ?? params.providerTxId,
      paymentMethodId: params.paymentMethodId ?? null,
      authorizationExpiresAt: params.authorizationExpiresAt ?? null,
      rawRequest: markedRequest(params.metadata),
    })
    .returning({ id: saasPaymentTransactions.id });

  return tx!.id;
}

export async function recordCapture(
  transactionId: string,
  capturedAmountCents: number
): Promise<void> {
  await db
    .update(saasPaymentTransactions)
    .set({
      status: TransactionStatus.CAPTURED,
      capturedAmountCents,
      transactionType: 'capture',
      updatedAt: new Date(),
    })
    .where(eq(saasPaymentTransactions.id, transactionId));
}

export async function recordVoid(transactionId: string): Promise<void> {
  await db
    .update(saasPaymentTransactions)
    .set({
      status: TransactionStatus.VOIDED,
      transactionType: 'void',
      updatedAt: new Date(),
    })
    .where(eq(saasPaymentTransactions.id, transactionId));
}

// ─── Reconciliation ─────────────────────────────────────────────────────────
// ─── Reconciliation ─────────────────────────────────────────────────────────

/** 10-second timeout for provider API calls */
const PROVIDER_TIMEOUT_MS = 10_000;

/**
 * Transport/auth problems are `unknown`, not `pending`: the sweep ages an
 * explicit `pending` into FAILED, and a Stripe outage must never do that.
 */
function statusForUnusableResponse(status: number): ProviderCheckStatus {
  if (status === 404) return 'failed';
  return 'unknown';
}

const checkStripeTransaction: ProviderCheckFn = async (providerTxId) => {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) return 'unknown';

  const isCheckout = providerTxId.startsWith('cs_');
  const url = isCheckout
    ? `https://api.stripe.com/v1/checkout/sessions/${providerTxId}`
    : `https://api.stripe.com/v1/subscriptions/${providerTxId}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${stripeKey}` },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });

  if (!res.ok) return statusForUnusableResponse(res.status);

  const data = (await res.json()) as Record<string, unknown>;
  // The webhook event carries these — give the subscription handler the same
  // handles on a recovered row.
  const event: ProviderCheckResult['event'] = {
    ...(typeof data.customer === 'string' && {
      providerCustomerId: data.customer,
    }),
    ...(typeof data.subscription === 'string' && {
      providerSubscriptionId: data.subscription,
    }),
    ...(!isCheckout && { providerSubscriptionId: providerTxId }),
  };

  let status: ProviderCheckStatus;
  if (isCheckout) {
    const paymentStatus = data.payment_status as string;
    status =
      paymentStatus === 'paid'
        ? 'successful'
        : paymentStatus === 'unpaid' || paymentStatus === 'no_payment_required'
          ? 'pending'
          : 'failed';
  } else {
    const subStatus = data.status as string;
    status =
      subStatus === 'active' || subStatus === 'trialing'
        ? 'successful'
        : subStatus === 'past_due' || subStatus === 'incomplete'
          ? 'pending'
          : 'failed';
  }

  return { status, providerData: data, event };
};

const checkNowPaymentsTransaction: ProviderCheckFn = async (
  providerTxId,
  tx
) => {
  if (
    !nowPaymentsConfigured() ||
    isTestPayment(tx.rawRequest) !== (paymentMode() === 'test')
  )
    return 'unknown';
  const { apiKey, apiBase } = nowPaymentsConfig();
  const baseUrl = `${apiBase}/v1`;

  const res = await fetch(`${baseUrl}/payment/${providerTxId}`, {
    headers: { 'x-api-key': apiKey },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });

  if (!res.ok) return statusForUnusableResponse(res.status);

  const data = (await res.json()) as Record<string, unknown>;
  const status = data.payment_status as string;

  // Only `finished` means the full amount settled — `confirmed` can still be
  // partial, which is why the IPN handler refuses to activate on it too. Now
  // that recovery fulfils, the sweep must draw the same line.
  if (status === 'finished') {
    return {
      status: 'successful',
      providerData: data,
      // Same synthetic customer handle the NOWPayments `finished` IPN emits,
      // so the subscription row looks identical whichever path activated it.
      event: { providerCustomerId: `np_org_${tx.organizationId}` },
    };
  }
  if (
    status === 'waiting' ||
    status === 'confirming' ||
    status === 'confirmed' ||
    status === 'sending'
  ) {
    return { status: 'pending', providerData: data };
  }
  return { status: 'failed', providerData: data };
};

/**
 * Provider checkers for every provider this install has credentials for —
 * the one set both reconciliation sweeps poll with, so a provider gets the
 * same `successful | failed | pending | unknown` reading whichever sweep asks.
 * Empty when no provider is configured (nothing can be confirmed).
 */
export function getConfiguredProviderChecks(): Record<string, ProviderCheck> {
  const providerChecks: Record<string, ProviderCheck> = {};
  // Only one installation may ask the gateways and settle what it learns.
  if (!isPrimaryBiller()) return providerChecks;

  if (process.env.STRIPE_SECRET_KEY) {
    providerChecks['stripe'] = checkStripeTransaction;
  }
  if (nowPaymentsConfigured()) {
    providerChecks['nowpayments'] = checkNowPaymentsTransaction;
  }

  return providerChecks;
}

/**
 * Reconcile stale pending payment transactions by checking with providers,
 * fulfilling anything the provider confirms as paid through the same dispatch
 * the webhook routes use. Called from the hourly dunning job via
 * `SubscriptionsDeps.runReconciliation`; the sweep itself only looks at rows
 * past the 24 h stale threshold. Younger rows are served by the approvals-only
 * sweep in `jobs/reconcile-approvals.ts`.
 */
export async function runReconciliation(): Promise<void> {
  const providerChecks = getConfiguredProviderChecks();

  if (Object.keys(providerChecks).length === 0) {
    return;
  }

  const result = await reconcileStalePendingTransactions(
    db,
    saasPaymentTransactions,
    providerChecks,
    {
      staleThresholdHours: 24,
      abandonAfterHours: 24,
      fulfil: (recovered) =>
        fulfilRecoveredPayment(recovered, {
          db,
          eventsTable: saasSubscriptionEvents,
        }),
    }
  );

  if (result.fulfilmentFailed > 0) {
    log.error(
      'Reconciliation recovered paid transactions it could not fulfil — see per-row errors above',
      result
    );
  } else if (result.checked > 0) {
    log.info('Reconciliation results', result);
  }
}
