import { isPrimaryBiller } from '../payment-mode';
import { cardEventId, deliverCardEvents } from './card-events';
import { resolveCardPayment } from './card-payment';
import { readCardPayment } from './card-state';
import { INOVIO } from './config';
import { and, asc, eq, gte, lt, or, sql } from 'drizzle-orm';

import {
  saasSubscriptionEvents as events,
  saasPaymentTransactions as payments,
} from '@/core-payments/schema/payments';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';

const logger = createLogger('inovio-sweep');
const MINUTE = 60_000;

/**
 * Finish what a lost answer, a closed browser or a crash left open: unknown
 * outcomes are looked up, abandoned pages closed, and paid orders delivered.
 * Renewals are driven by core-subscriptions, except for their delivery.
 */
export async function reconcileCardPayments() {
  // Closing an abandoned page and delivering a paid order need no gateway.
  const mayAsk = isPrimaryBiller();
  const now = Date.now();
  const open = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.providerId, INOVIO),
        eq(payments.status, 'pending'),
        sql`${payments.rawRequest}->'renewal' IS NULL`,
        lt(payments.updatedAt, new Date(now - 3 * MINUTE))
      )
    )
    .orderBy(asc(payments.updatedAt))
    .limit(200);
  const claim = sql`(SELECT e.data->>'delivered' FROM ${events} e WHERE e.provider_event_id=${INOVIO + ':'}||${payments.id}||(CASE WHEN ${payments.status}='refunded' THEN ':refunded' ELSE ':settled' END))`;
  const undelivered = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.providerId, INOVIO),
        or(eq(payments.status, 'successful'), eq(payments.status, 'refunded')),
        sql`${payments.rawResponse}->>'settledAt' IS NOT NULL`,
        lt(payments.updatedAt, new Date(now - 10 * MINUTE)),
        gte(payments.updatedAt, new Date(now - 14 * 24 * 60 * MINUTE)),
        sql`${claim} IS NULL`
      )
    )
    .orderBy(asc(payments.updatedAt))
    .limit(100);
  for (const row of open) {
    const payment = readCardPayment(row);
    if (
      payment &&
      (mayAsk || ['created', 'challenge'].includes(payment.state.stage))
    )
      await resolveCardPayment(payment).catch((error: unknown) =>
        logger.error('Card payment could not be resolved', {
          transactionId: row.id,
          error: error instanceof Error ? error.message : 'unknown',
        })
      );
  }
  for (const row of undelivered) {
    const payment = readCardPayment(row);
    if (!payment) continue;
    const outcome = payment.state.stage === 'refunded' ? 'refunded' : 'settled';
    // A claim this old without a delivery belongs to a process that died.
    await db
      .delete(events)
      .where(
        and(
          eq(events.providerId, INOVIO),
          eq(events.providerEventId, cardEventId(payment.id, outcome)),
          sql`${events.data}->>'delivered' IS NULL`,
          lt(events.createdAt, new Date(now - 10 * MINUTE))
        )
      );
    // Failures are logged and sent to staff by the delivery itself.
    await deliverCardEvents(payment, outcome).catch(() => undefined);
  }
}
