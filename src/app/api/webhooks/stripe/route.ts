import { and, eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';

import { getProvider } from '@/core-payments/lib/factory';
import {
  recordPaymentReview,
  reserveStripeRefund,
} from '@/core-payments/lib/payment-review';
import { VerifiedStripeMappingError } from '@/core-payments/lib/stripe-review';
import { requirePaymentWebhookHandler } from '@/core-payments/lib/webhook-registry';
import { isDuplicateKeyError } from '@/core/crud/drizzle-utils';
import { sendStaffAlert } from '@/core/lib/email/staff-alert';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';
import { saasSubscriptionEvents } from '@/server/db/schema';

const logger = createLogger('stripe-webhook');

/**
 * Release the idempotency claim for a failed event so Stripe's automatic
 * retry is processed instead of being swallowed as a duplicate. Best-effort:
 * if the delete itself fails, the event needs manual replay.
 */
async function releaseEventClaim(stripeEventId: string): Promise<void> {
  try {
    await db
      .delete(saasSubscriptionEvents)
      .where(
        and(
          eq(saasSubscriptionEvents.providerId, 'stripe'),
          eq(saasSubscriptionEvents.providerEventId, stripeEventId)
        )
      );
  } catch (err) {
    logger.error(
      'Failed to release webhook idempotency claim — replay manually',
      {
        stripeEventId,
        error: String(err),
      }
    );
  }
}

export async function POST(request: Request) {
  const stripeProvider = await getProvider('stripe');
  if (!stripeProvider) {
    return NextResponse.json(
      { error: 'Billing not configured' },
      { status: 503 }
    );
  }

  let event;
  try {
    event = await stripeProvider.handleWebhook(request);
  } catch (err) {
    if (err instanceof VerifiedStripeMappingError) {
      logger.error('Verified Stripe event requires reconciliation');
      await sendStaffAlert(
        'stripe-webhook',
        new VerifiedStripeMappingError(),
        null,
        { kind: 'money-event' }
      );
      return NextResponse.json({ error: 'Processing failed' }, { status: 500 });
    }
    logger.error('Stripe webhook verification failed');
    // A wrong STRIPE_WEBHOOK_SECRET fails every event this way; anyone can also
    // POST junk here, so the alert rides the capped `unverified` path.
    await sendStaffAlert(
      'stripe-webhook',
      new Error('Stripe webhook verification failed'),
      null,
      { kind: 'unverified' }
    );
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  // Idempotency check via _eventId set by the Stripe provider
  const stripeEventId = (event.providerData as Record<string, unknown>)
    ?._eventId as string | undefined;
  if (!stripeEventId) {
    return NextResponse.json({ error: 'Missing event ID' }, { status: 400 });
  }

  // Bind the route even if processing fails. Only unchanged evidence can retry the handler.
  if (event.type === 'payment.refunded' && !stripeProvider.syntheticMerchant) {
    try {
      await reserveStripeRefund(db, event, stripeEventId);
    } catch {
      await sendStaffAlert(
        'stripe-webhook',
        new Error('Stripe refund correlation failed'),
        null,
        { kind: 'money-event', diagnostics: { stripeEventId } }
      );
      return NextResponse.json({ error: 'Processing failed' }, { status: 500 });
    }
  }
  if (event.type === 'payment.review') {
    try {
      await recordPaymentReview(db, event, stripeEventId);
      return NextResponse.json({ received: true, review: true });
    } catch {
      logger.error('Failed to retain Stripe review event', { stripeEventId });
      await sendStaffAlert(
        'stripe-webhook',
        new Error('Stripe review unavailable'),
        null,
        { kind: 'money-event', diagnostics: { stripeEventId } }
      );
      return NextResponse.json(
        { error: 'Review unavailable' },
        { status: 500 }
      );
    }
  }

  // Atomic idempotency: INSERT or bail if already processed
  try {
    await db.insert(saasSubscriptionEvents).values({
      providerId: 'stripe',
      providerEventId: stripeEventId,
      type: event.type,
      data: event.providerData as Record<string, unknown>,
    });
  } catch (err) {
    // Drizzle wraps the pg error (code sits on err.cause) — never string-match the message.
    if (isDuplicateKeyError(err)) {
      return NextResponse.json({ received: true, duplicate: true });
    }
    throw err;
  }

  // ── Route one-time purchases by checkout metadata.type ────────────────────
  // Modules register handlers ('store_order', 'token_pack', …) at server
  // init via registerPaymentWebhookHandler(); only untyped events fall through
  // to the subscription handler below. Missing typed handlers must retry.
  const eventMetadata = (event.providerData as Record<string, unknown>)
    ?.metadata as Record<string, string> | undefined;
  if (eventMetadata?.type !== undefined) {
    try {
      const oneTimeHandler = requirePaymentWebhookHandler(eventMetadata.type);
      const result = await oneTimeHandler({
        event,
        providerId: 'stripe',
        eventId: stripeEventId,
        metadata: eventMetadata ?? {},
      });
      return NextResponse.json({ received: true, ...(result ?? {}) });
    } catch (err) {
      logger.error('Error processing one-time payment webhook', {
        type: eventMetadata?.type,
        error: String(err),
      });
      // Verified event, handler bug: Stripe retries for 3 days, then the
      // payment is gone for good — a human must see this before that.
      await sendStaffAlert('stripe-webhook', err, event.providerData, {
        kind: 'money-event',
        diagnostics: {
          stripeEventId,
          type: event.type,
          handler: eventMetadata?.type,
        },
      });
      await releaseEventClaim(stripeEventId);
      return NextResponse.json({ error: 'Processing failed' }, { status: 500 });
    }
  }

  // ── Route subscription events (dynamic — core-subscriptions may not be installed) ──
  try {
    const { handleSubscriptionWebhookEvent } =
      await import('@/core-subscriptions/lib/webhook-handler');
    await handleSubscriptionWebhookEvent({ event, providerId: 'stripe' });
  } catch (err) {
    logger.error('Error processing Stripe subscription webhook', {
      error: String(err),
    });
    await sendStaffAlert('stripe-webhook', err, event.providerData, {
      kind: 'money-event',
      diagnostics: { stripeEventId, type: event.type, handler: 'subscription' },
    });
    await releaseEventClaim(stripeEventId);
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}
