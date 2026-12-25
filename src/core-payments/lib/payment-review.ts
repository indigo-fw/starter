import type { WebhookEvent } from '../types/payment';
import { type ReviewNotice, reviewNoticeSchema } from './stripe-review';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';

import type { DbClient, DrizzleDB } from '@/server/db';

async function bindRoute(
  tx: DbClient,
  notice: ReviewNotice,
  destination: 'review' | 'refund',
  event: WebhookEvent
) {
  const metadata =
    destination === 'refund'
      ? Object.entries(event.providerData?.metadata ?? {}).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0
        )
      : [];
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        notice,
        metadata,
        destination === 'refund' ? event.paymentReceipt?.paidAt : null,
      ])
    )
    .digest('hex');
  const result = await tx.execute<{ ok: number }>(sql`
  INSERT INTO public.saas_payment_event_routes AS r
  (environment,account_scope,provider_event_id,destination,evidence_sha256)
  SELECT ${notice.environment},${notice.accountScope},${notice.eventId},${destination},${digest}
  WHERE ${destination}='review' OR NOT EXISTS (
   SELECT 1 FROM public.saas_payment_reviews WHERE provider_id='stripe' AND environment=${notice.environment}
   AND account_scope=${notice.accountScope} AND provider_event_id=${notice.eventId})
  ON CONFLICT(environment,account_scope,provider_event_id) DO UPDATE SET destination=excluded.destination
   WHERE r.destination=excluded.destination AND r.evidence_sha256=excluded.evidence_sha256
  RETURNING 1 AS ok`);
  if (!result[0])
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Stripe event evidence changed',
    });
}

export async function reserveStripeRefund(
  db: DrizzleDB,
  event: WebhookEvent,
  eventId: string
) {
  const notice = reviewNoticeSchema.parse(event.stripeRefund);
  if (
    event.type !== 'payment.refunded' ||
    notice.kind !== 'charge.refunded' ||
    notice.accountScope !== 'platform' ||
    notice.eventId !== eventId ||
    notice.kind !== event.providerData?._eventType ||
    notice.payment === null ||
    notice.amount !== notice.original ||
    notice.amount !== event.paymentReceipt?.amountCents ||
    notice.payment !== event.paymentReceipt.reference ||
    notice.currency !== event.paymentReceipt.currency.toUpperCase() ||
    event.checkoutPaymentStatus !== 'refunded'
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Stripe refund evidence missing',
    });
  await bindRoute(db, notice, 'refund', event);
}

/** One durable claim per verified observation. A partial return is cumulative, never a new debit. */
export async function recordPaymentReview(
  db: DrizzleDB,
  event: WebhookEvent,
  eventId: string
) {
  const notice = reviewNoticeSchema.parse(event.reviewNotice);
  if (
    event.type !== 'payment.review' ||
    notice.eventId !== eventId ||
    event.providerData?._eventType !== notice.kind
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Payment review correlation failed',
    });
  const refund = notice.kind === 'charge.refunded';
  return db.transaction(async (tx) => {
    await bindRoute(tx, notice, 'review', event);
    const result = await tx.execute<{ id: string }>(sql`
  INSERT INTO public.saas_payment_reviews AS r
  (id,provider_id,environment,account_scope,provider_event_id,event_type,charge_id,payment_reference,dispute_id,dispute_status,amount_minor,currency,original_minor,occurred_at)
  VALUES(${crypto.randomUUID()},'stripe',${notice.environment},${notice.accountScope},${eventId},${notice.kind},${notice.charge},${notice.payment},
  ${refund ? null : notice.dispute},${refund ? null : notice.status},${notice.amount},${notice.currency},${refund ? notice.original : null},to_timestamp(${notice.occurred}))
  ON CONFLICT(provider_id,environment,account_scope,provider_event_id) DO UPDATE SET provider_event_id=excluded.provider_event_id
   WHERE (r.event_type,r.charge_id,r.payment_reference,r.dispute_id,r.dispute_status,r.amount_minor,r.currency,r.original_minor,r.occurred_at)
    IS NOT DISTINCT FROM (excluded.event_type,excluded.charge_id,excluded.payment_reference,excluded.dispute_id,excluded.dispute_status,excluded.amount_minor,excluded.currency,excluded.original_minor,excluded.occurred_at)
   RETURNING id`);
    if (!result[0])
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Payment review event changed',
      });
  });
}
