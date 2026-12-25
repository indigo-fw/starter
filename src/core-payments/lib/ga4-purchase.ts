import type { SubscriptionPaymentReceipt } from '../types/payment';
import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import { paymentCurrency } from '@/core/lib/payment-currency';

assertServerRuntime();

const uuid = z.string().uuid();
const scopeSchema = z
  .object({
    deploymentId: uuid,
    siteId: uuid,
    organizationId: uuid,
    measurementId: z.string().regex(/^G-[A-Z0-9]{4,20}$/),
  })
  .strict();
const cents = z.number().int().min(0).max(2147483647);
const schema = z
  .object({
    payment: z
      .object({
        scope: scopeSchema,
        nativePaymentId: uuid,
        kind: z.enum(['subscription', 'token_pack', 'store_order']),
        state: z.enum(['settled', 'pending', 'failed', 'refunded', 'unknown']),
        receipt: z
          .object({
            reference: z.string().min(1).max(255),
            amountCents: cents,
            currency: z.string().regex(/^[A-Za-z]{3}$/),
            paidAt: z.date(),
          })
          .strict(),
        taxCents: cents,
        shippingCents: cents,
      })
      .strict(),
    currentAnalyticsConsent: z.enum(['granted', 'denied', 'unknown']),
    attribution: z
      .object({
        scope: scopeSchema,
        nativePaymentId: uuid,
        analyticsConsent: z.enum(['granted', 'denied', 'unknown']),
        capturedAt: z.date(),
        clientId: z.string().regex(/^[1-9]\d{0,19}\.[1-9]\d{0,19}$/),
        sessionId: z.string().regex(/^[1-9]\d{0,15}$/),
      })
      .strict()
      .nullable(),
  })
  .strict();

export interface Ga4PaymentScope {
  deploymentId: string;
  siteId: string;
  organizationId: string;
  measurementId: string;
}

export interface Ga4PurchaseInput {
  /** Read from a committed, authorized native payment, never from a return URL or client quote. */
  payment: {
    scope: Ga4PaymentScope;
    /** Stable per charge, including each renewal; never a subscription or webhook event ID. */
    nativePaymentId: string;
    kind: 'subscription' | 'token_pack' | 'store_order';
    state: 'settled' | 'pending' | 'failed' | 'refunded' | 'unknown';
    receipt: SubscriptionPaymentReceipt;
    taxCents: number;
    shippingCents: number;
  };
  currentAnalyticsConsent: 'granted' | 'denied' | 'unknown';
  /** Persisted server-bound capture, including the actual gtag IDs and capture-time consent. */
  attribution: {
    scope: Ga4PaymentScope;
    nativePaymentId: string;
    analyticsConsent: 'granted' | 'denied' | 'unknown';
    capturedAt: Date;
    clientId: string;
    sessionId: string;
  } | null;
}

export type Ga4PurchaseSkipReason =
  | 'not_settled'
  | 'zero_amount'
  | 'consent_missing'
  | 'attribution_missing'
  | 'scope_mismatch'
  | 'payment_in_future'
  | 'payment_too_old'
  | 'attribution_outside_session';

/**
 * Pure preparation only. This does not authenticate input, persist deduplication,
 * load credentials, emit browser events or contact Google. Callers own those steps.
 */
export function prepareGa4Purchase(raw: Ga4PurchaseInput, now: Date) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success || !Number.isSafeInteger(now.getTime()))
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid purchase measurement input',
    });
  const { payment, attribution, currentAnalyticsConsent } = parsed.data;
  const skip = (reason: Ga4PurchaseSkipReason) => ({
    status: 'skipped' as const,
    reason,
  });
  if (payment.state !== 'settled') return skip('not_settled');
  if (payment.receipt.amountCents === 0) return skip('zero_amount');
  if (currentAnalyticsConsent !== 'granted') return skip('consent_missing');
  if (!attribution) return skip('attribution_missing');
  if (attribution.analyticsConsent !== 'granted')
    return skip('consent_missing');
  if (
    payment.nativePaymentId.toLowerCase() !==
      attribution.nativePaymentId.toLowerCase() ||
    payment.scope.measurementId !== attribution.scope.measurementId ||
    (['deploymentId', 'siteId', 'organizationId'] as const).some(
      (key) =>
        payment.scope[key].toLowerCase() !==
        attribution.scope[key].toLowerCase()
    )
  )
    return skip('scope_mismatch');
  const paid = payment.receipt.paidAt.getTime();
  const captured = attribution.capturedAt.getTime();
  const sessionStarted = Number(attribution.sessionId) * 1000;
  if (paid > now.getTime()) return skip('payment_in_future');
  if (now.getTime() - paid > 72 * 60 * 60 * 1000)
    return skip('payment_too_old');
  // Expired checkout sessions must not be attached to later off-session renewals.
  if (
    !Number.isSafeInteger(sessionStarted) ||
    sessionStarted <= 0 ||
    sessionStarted > captured ||
    captured > paid ||
    now.getTime() - sessionStarted > 24 * 60 * 60 * 1000
  )
    return skip('attribution_outside_session');
  const timestampMicros = paid * 1000;
  const valueCents =
    payment.receipt.amountCents - payment.taxCents - payment.shippingCents;
  if (
    !Number.isSafeInteger(timestampMicros) ||
    timestampMicros <= 0 ||
    valueCents < 0
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid purchase measurement amounts or timestamp',
    });
  const currency = paymentCurrency(payment.receipt.currency).toUpperCase();
  // A shared server-issued ID joins browser and server copies without exposing processor references.
  const transactionId = createHash('sha256')
    .update(
      JSON.stringify([
        'indigo-ga4-purchase-v1',
        payment.scope.deploymentId.toLowerCase(),
        payment.kind,
        payment.nativePaymentId.toLowerCase(),
      ])
    )
    .digest('hex');
  const ecommerce = {
    transaction_id: transactionId,
    currency,
    value: valueCents / 100,
    tax: payment.taxCents / 100,
    shipping: payment.shippingCents / 100,
    items: [{ item_id: payment.kind, price: valueCents / 100, quantity: 1 }],
  };
  return {
    status: 'prepared' as const,
    measurementId: payment.scope.measurementId,
    transactionId,
    browserEvent: {
      event: 'purchase' as const,
      ecommerce: structuredClone(ecommerce),
    },
    measurementPayload: {
      client_id: attribution.clientId,
      timestamp_micros: timestampMicros,
      consent: {
        ad_user_data: 'DENIED' as const,
        ad_personalization: 'DENIED' as const,
      },
      events: [
        {
          name: 'purchase' as const,
          params: { ...ecommerce, session_id: attribution.sessionId },
        },
      ],
    },
  };
}
