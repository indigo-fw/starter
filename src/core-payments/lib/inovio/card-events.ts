import type { CardPayment } from './card-state';
import { INOVIO } from './config';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { dispatchPaymentEvent } from '@/core-payments/lib/webhook-registry';
import { saasSubscriptionEvents as events } from '@/core-payments/schema/payments';
import type {
  BillingInterval,
  WebhookEvent,
} from '@/core-payments/types/payment';
import { isDuplicateKeyError } from '@/core/crud/drizzle-utils';
import { sendStaffAlert } from '@/core/lib/email/staff-alert';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';

const logger = createLogger('inovio-payments');
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Terms are counted in days, exactly as they were sold before. */
export const TERM_DAYS: Record<BillingInterval, number> = {
  monthly: 30,
  quarterly: 90,
  yearly: 365,
};

/** Marks a renewal charge. Written by the renewal schedule, never by a checkout. */
export const renewalSchema = z.object({
  subscriptionId: z.uuid(),
  providerSubscriptionId: z.string().min(1).max(255),
  termEnd: z.iso.datetime(),
});

/** A first term sold shorter than its interval. The renewal then runs the full interval. */
export const trialTerms = z.object({
  days: z.number().int().min(1).max(365),
  tokens: z.number().int().min(0).max(100_000).optional(),
});

export const cardPaymentReference = (id: string) => INOVIO + ':' + id;

function interval(payment: CardPayment): BillingInterval {
  const parsed = z
    .enum(['monthly', 'quarterly', 'yearly'])
    .safeParse(payment.interval);
  if (!parsed.success || !payment.planId)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Card payment has no membership terms',
    });
  return parsed.data;
}

function metadata(payment: CardPayment): Record<string, string> {
  return z
    .record(z.string(), z.string())
    .catch({})
    .parse(payment.request.metadata);
}

function receipt(payment: CardPayment) {
  const paidAt = new Date(payment.state.settledAt ?? '');
  if (!Number.isFinite(paidAt.getTime()))
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Card payment is not settled',
    });
  return {
    reference: cardPaymentReference(payment.id),
    amountCents: payment.amountCents,
    currency: payment.currency,
    paidAt,
  };
}

function customer(payment: CardPayment) {
  return payment.state.customerId || 'inovio_org_' + payment.organizationId;
}

/** What the rest of the application is told about a settled payment. */
export function settledEvents(payment: CardPayment): WebhookEvent[] {
  const paid = receipt(payment);
  const meta = metadata(payment);
  const common = {
    organizationId: payment.organizationId,
    checkoutPaymentStatus: 'accepted' as const,
    providerCheckoutReference: payment.id,
    paymentReceipt: paid,
    // Prices are final. No tax or shipping is charged on top or shown apart.
    paymentAmounts: {
      reference: paid.reference,
      currency: paid.currency,
      amountCents: paid.amountCents,
      taxCents: 0,
      shippingCents: 0,
    },
  };
  if (payment.request.mode === 'payment')
    return [
      {
        ...common,
        type: 'payment.completed',
        providerData: { metadata: meta, amountCents: payment.amountCents },
      },
    ];
  const term = interval(payment);
  const trial =
    payment.request.trial === undefined
      ? null
      : trialTerms.parse(payment.request.trial);
  const terms = {
    organizationId: payment.organizationId,
    planId: payment.planId ?? undefined,
    interval: term,
    status: 'active',
    periodStart: paid.paidAt,
    periodEnd: new Date(
      paid.paidAt.getTime() +
        (trial?.days ?? TERM_DAYS[term]) * DAY_MS +
        (payment.state.carryMs ?? 0)
    ),
  };
  const renewal = renewalSchema.safeParse(payment.request.renewal);
  if (renewal.success) {
    const target = {
      ...terms,
      subscriptionId: renewal.data.subscriptionId,
      providerSubscriptionId: renewal.data.providerSubscriptionId,
    };
    return [
      { ...target, type: 'subscription.updated' },
      { ...target, type: 'subscription.paid', paymentReceipt: paid },
    ];
  }
  return [
    {
      ...common,
      ...terms,
      type: 'subscription.activated',
      ...(trial?.tokens !== undefined && { paidTokens: trial.tokens }),
      providerCustomerId: customer(payment),
      providerSubscriptionId: cardPaymentReference(payment.id),
      providerData: {
        ...meta,
        metadata: meta,
        amountCents: payment.amountCents,
      },
    },
  ];
}

export function failedEvents(payment: CardPayment): WebhookEvent[] {
  // A failed renewal belongs to the renewal schedule, not to a checkout.
  if (payment.request.renewal !== undefined) return [];
  const meta = metadata(payment);
  return [
    {
      type: 'payment.failed',
      checkoutPaymentStatus: 'failed',
      providerCheckoutReference: payment.id,
      organizationId: payment.organizationId,
      planId: payment.planId ?? undefined,
      providerData: { ...meta, metadata: meta },
    },
  ];
}

export function refundedEvents(payment: CardPayment): WebhookEvent[] {
  const meta = metadata(payment);
  const renewal = renewalSchema.safeParse(payment.request.renewal);
  const oneTime = payment.request.mode === 'payment';
  return [
    {
      type: 'payment.refunded',
      checkoutPaymentStatus: 'refunded',
      organizationId: payment.organizationId,
      planId: payment.planId ?? undefined,
      paymentReceipt: receipt(payment),
      ...(!oneTime && {
        endsPaidTerm: true,
        providerSubscriptionId: renewal.success
          ? renewal.data.providerSubscriptionId
          : cardPaymentReference(payment.id),
      }),
      providerData: {
        // An untyped event is a membership event, so the metadata stays typed only for packs.
        ...(oneTime ? { metadata: meta } : meta),
        ...(meta.userId && { userId: meta.userId }),
        amountRefunded: payment.amountCents,
      },
    },
  ];
}

type CardOutcome = 'settled' | 'failed' | 'refunded';
export const cardEventId = (id: string, outcome: CardOutcome) =>
  [INOVIO, id, outcome].join(':');

/**
 * Deliver one outcome once. The claim makes a browser answer, a postback and the
 * hourly check of the same payment harmless; a failed delivery releases it, so
 * the next of them delivers.
 */
export async function deliverCardEvents(
  payment: CardPayment,
  outcome: CardOutcome
): Promise<boolean> {
  const list =
    outcome === 'settled'
      ? settledEvents(payment)
      : outcome === 'refunded'
        ? refundedEvents(payment)
        : failedEvents(payment);
  const first = list[0];
  if (!first) return false;
  const eventId = cardEventId(payment.id, outcome);
  try {
    await db.insert(events).values({
      providerId: INOVIO,
      providerEventId: eventId,
      type: first.type,
      data: { transactionId: payment.id },
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) return false;
    throw error;
  }
  try {
    for (const event of list)
      await dispatchPaymentEvent({ event, providerId: INOVIO, eventId });
    await db
      .update(events)
      .set({ data: { transactionId: payment.id, delivered: true } })
      .where(
        and(eq(events.providerId, INOVIO), eq(events.providerEventId, eventId))
      );
    return true;
  } catch (error) {
    await db
      .delete(events)
      .where(
        and(eq(events.providerId, INOVIO), eq(events.providerEventId, eventId))
      )
      .catch(() =>
        logger.error('Could not release a payment claim', {
          transactionId: payment.id,
        })
      );
    logger.error('Card payment could not be delivered', {
      transactionId: payment.id,
      outcome,
      error: error instanceof Error ? error.message : 'unknown',
    });
    await sendStaffAlert('inovio-payment', error, undefined, {
      kind: 'money-event',
      diagnostics: { transactionId: payment.id, outcome },
    });
    throw error;
  }
}
