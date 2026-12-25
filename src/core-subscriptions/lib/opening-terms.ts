import type { RetryRecord } from './local-renewal-attempts';
import { assertSubscriptionPeriodPaymentGrant } from './payment-grant-evidence';
import { isBillingInterval } from './plan-interval';
import { sql } from 'drizzle-orm';

import type { BillingInterval } from '@/core-payments/types/payment';
import type { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';
import type { DbClient, DrizzleDBOrTx } from '@/server/db';

/**
 * The term another biller sold before this application took over the renewals. It is
 * evidence for exactly that term: no payment, receipt or credit is invented for it.
 */
export interface OpeningTerm {
  subscriptionId: string;
  interval: BillingInterval;
  currency: string;
  /** Price of every renewal of this interval, as the member agreed to it. */
  priceCents: number;
  /** Lower price promised for the first renewal only. */
  firstPriceCents: number | null;
  periodStart: Date;
  periodEnd: Date;
  /** Declines the former biller already had for this term. */
  failures: number;
  /** The former biller had moved the charge to this moment. */
  chargeAfter: Date | null;
  /** The one lifetime cancellation offer was already used there. */
  offerUsed: boolean;
}

type Term = Pick<
  typeof saasSubscriptions.$inferSelect,
  'id' | 'interval' | 'currentPeriodStart' | 'currentPeriodEnd'
>;

export async function readOpeningTerm(
  client: DbClient,
  subscriptionId: string
): Promise<OpeningTerm | null> {
  const utc = (column: string) =>
    sql.raw(`to_char(${column},'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
  const [row] = await client.execute<{
    billing_interval: string;
    currency: string;
    price_cents: number;
    first_price_cents: number | null;
    starts: string;
    ends: string;
    failures: number;
    charge_after: string | null;
    offer_used: boolean;
  }>(
    sql`SELECT billing_interval,currency,price_cents,first_price_cents,failures,offer_used,
          ${utc('period_start')} AS starts,${utc('period_end')} AS ends,${utc('charge_after')} AS charge_after
        FROM public.saas_opening_terms WHERE subscription_id=${subscriptionId} LIMIT 1`
  );
  if (!row || !isBillingInterval(row.billing_interval)) return null;
  return {
    subscriptionId,
    interval: row.billing_interval,
    currency: row.currency,
    priceCents: row.price_cents,
    firstPriceCents: row.first_price_cents,
    periodStart: new Date(row.starts),
    periodEnd: new Date(row.ends),
    failures: row.failures,
    chargeAfter: row.charge_after ? new Date(row.charge_after) : null,
    offerUsed: row.offer_used,
  };
}

/** Whether the membership is still in the term it was taken over with. */
export function inOpeningTerm(
  term: OpeningTerm | null,
  sub: Term
): term is OpeningTerm {
  return (
    !!term &&
    term.subscriptionId === sub.id &&
    term.interval === sub.interval &&
    term.periodStart.getTime() === sub.currentPeriodStart?.getTime() &&
    term.periodEnd.getTime() === sub.currentPeriodEnd?.getTime()
  );
}

/** What the next renewal of the given interval costs, null when the plan price applies. */
export function openingPrice(
  term: OpeningTerm | null,
  sub: Term,
  interval: string | null
): number | null {
  if (!term || term.interval !== interval) return null;
  return (inOpeningTerm(term, sub) && term.firstPriceCents) || term.priceCents;
}

/** The former biller's declines, in the shape of the last decline here. */
export function openingRetry(
  term: OpeningTerm | null,
  sub: Term
): RetryRecord | undefined {
  return inOpeningTerm(term, sub) && term.failures > 0
    ? {
        id: term.subscriptionId,
        failures: term.failures,
        retry_at: term.chargeAfter?.toISOString() ?? null,
      }
    : undefined;
}

/**
 * Proof that the current term is paid: the receipt from here, or the term the
 * membership was taken over with. Throws without either.
 */
export async function assertPaidTerm(
  tx: DrizzleDBOrTx,
  sub: typeof saasSubscriptions.$inferSelect,
  now = new Date()
) {
  const opening = await readOpeningTerm(tx, sub.id);
  if (inOpeningTerm(opening, sub))
    return {
      id: opening.subscriptionId,
      amountCents: opening.priceCents,
      currency: opening.currency,
      periodStart: opening.periodStart,
      opening: true,
    };
  const receipt = await assertSubscriptionPeriodPaymentGrant(tx, sub, now);
  return {
    id: receipt.id,
    amountCents: receipt.amountCents,
    currency: receipt.currency,
    periodStart: receipt.periodStart,
    opening: false,
  };
}
