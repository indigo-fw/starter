import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { erasedCheckoutBinding } from '@/core-payments/lib/checkout-inspection';
import {
  nowPaymentsConfig,
  nowPaymentsConfigured,
} from '@/core-payments/lib/payment-mode';
import {
  type TransactionRow,
  getTransaction,
} from '@/core-payments/lib/transaction-service';
import type {
  CheckoutInspection,
  CheckoutInspectionRequest,
  ErasedCheckoutObservation,
  WebhookEvent,
} from '@/core-payments/types/payment';

const idSchema = z
  .union([
    z.string().regex(/^[0-9]{1,40}$/),
    z.number().int().nonnegative().safe(),
  ])
  .transform(String);
// The test mark is not part of the order.
const metadataSchema = z.preprocess(
  (value) => {
    if (typeof value !== 'object' || value === null) return value;
    const { test: _test, ...order } = value as Record<string, unknown>;
    return order;
  },
  z
    .record(z.string().max(64), z.string().max(512))
    .refine((value) => Object.keys(value).length <= 64)
);
function refuse(message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}
function cents(value: unknown) {
  const text =
    typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,10}(?:\.\d{1,2}0{0,6})?$/.test(text))
    refuse('Processor fiat quote cannot be represented exactly in cents');
  const [major = '', fraction = ''] = text.split('.'),
    minor = Number(major) * 100 + Number(fraction.padEnd(2, '0').slice(0, 2));
  if (minor > 2147483647) refuse('Processor fiat amount is out of range');
  return Number(minor);
}

export function assertNowPaymentsCheckoutIdentity(
  row: TransactionRow,
  body: Record<string, unknown>,
  expectedPaymentId?: string
) {
  const actualId = idSchema.safeParse(body.payment_id),
    invoice = idSchema.safeParse(body.invoice_id);
  const stored = z.record(z.string(), z.unknown()).safeParse(row.rawResponse);
  const priorId = stored.success
    ? idSchema.safeParse(stored.data.payment_id)
    : null;
  if (
    row.providerId !== 'nowpayments' ||
    !actualId.success ||
    (expectedPaymentId !== undefined && actualId.data !== expectedPaymentId) ||
    (row.status === 'successful' &&
      priorId?.success &&
      priorId.data !== actualId.data) ||
    body.order_id !== row.id ||
    !invoice.success ||
    invoice.data !== row.providerTxId ||
    cents(body.price_amount) !== row.amountCents ||
    typeof body.price_currency !== 'string' ||
    body.price_currency.toLowerCase() !== row.currency
  )
    refuse(
      'Crypto processor payment does not match the original order, invoice or fiat quote'
    );
}
/** Uses GET payment status, never the invoice ID as a payment ID and never a synthetic signature. */
async function readNowPaymentsCheckout(request: CheckoutInspectionRequest) {
  const reference = z.string().uuid().parse(request.providerReference),
    row = await getTransaction(reference);
  if (!row || row.providerId !== 'nowpayments')
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Crypto checkout transaction not found',
    });
  const parsed = metadataSchema.safeParse(row.rawRequest);
  const oneTime = row.planId === null;
  if (!parsed.success || (!oneTime && row.interval !== 'yearly'))
    refuse('Crypto checkout has incomplete original product evidence');
  if (
    request.expectedCheckoutId !== undefined &&
    (!z.string().uuid().safeParse(request.expectedCheckoutId).success ||
      parsed.data.billingCheckoutId !== request.expectedCheckoutId)
  )
    refuse('Crypto transaction belongs to a different checkout');
  const metadata = {
      ...parsed.data,
      orgId: row.organizationId,
      ...(row.planId !== null && { planId: row.planId }),
    },
    base = {
      providerReference: reference,
      mode: oneTime ? ('payment' as const) : ('subscription' as const),
      metadata,
    };
  const raw = z.record(z.string(), z.unknown()).safeParse(row.rawResponse),
    storedId = raw.success ? idSchema.safeParse(raw.data.payment_id) : null;
  const paymentId = idSchema.safeParse(
    request.paymentReference ?? (storedId?.success ? storedId.data : undefined)
  );
  if (!paymentId.success)
    refuse(
      'The NOWPayments payment ID is required when no callback was recorded; an invoice ID is not a payment ID'
    );
  if (
    row.status === 'successful' &&
    storedId?.success &&
    storedId.data !== paymentId.data
  )
    refuse(
      'This successful transaction is already bound to a different processor payment'
    );
  const { apiBase, apiKey: key } = nowPaymentsConfig();
  if (!nowPaymentsConfigured())
    refuse('Crypto processor inspection is not configured');
  let response: Response;
  try {
    response = await fetch(apiBase + '/v1/payment/' + paymentId.data, {
      headers: { 'x-api-key': key },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return { base, state: 'unknown' } as const;
  }
  if (!response.ok) return { base, state: 'unknown' } as const;
  let decoded: unknown;
  try {
    decoded = await response.json();
  } catch {
    return { base, state: 'unknown' } as const;
  }
  const object = z.record(z.string(), z.unknown()).safeParse(decoded);
  if (!object.success) return { base, state: 'unknown' } as const;
  const body = object.data;
  assertNowPaymentsCheckoutIdentity(row, body, paymentId.data);
  const status = body.payment_status;
  if (
    [
      'waiting',
      'confirming',
      'confirmed',
      'sending',
      'partially_paid',
    ].includes(String(status))
  )
    return { base, state: 'pending' } as const;
  if (!['finished', 'failed', 'expired'].includes(String(status)))
    return { base, state: 'unknown' } as const;
  return {
    base,
    state: 'observed',
    status,
    row,
    body,
    paymentId: paymentId.data,
  } as const;
}

export async function inspectErasedNowPaymentsCheckout(
  request: CheckoutInspectionRequest
): Promise<ErasedCheckoutObservation> {
  const proof = await readNowPaymentsCheckout(request);
  const binding = erasedCheckoutBinding(proof.base);
  if (
    proof.state === 'observed' &&
    proof.status === 'finished' &&
    proof.row.status !== 'refunded'
  )
    return {
      ...binding,
      state: 'accepted',
      interval: proof.row.interval ?? undefined,
      amountCents: proof.row.amountCents,
      currency: proof.row.currency,
      paymentReference: 'nowpayments:' + proof.paymentId,
    };
  // A failed payment ID does not establish closure of the invoice or its other attempts.
  return {
    ...binding,
    state: proof.state === 'pending' ? 'pending' : 'unknown',
  };
}

export async function inspectNowPaymentsCheckout(
  request: CheckoutInspectionRequest,
  map: (
    tx: TransactionRow,
    body: Record<string, unknown>
  ) => Promise<WebhookEvent>
): Promise<CheckoutInspection> {
  const proof = await readNowPaymentsCheckout(request);
  if (proof.state !== 'observed') return { ...proof.base, state: proof.state };
  const { base, row, body, status } = proof;
  const event = await map(row, body);
  if (status === 'finished' && event.type === 'payment.completed')
    return {
      ...base,
      state: 'accepted',
      event: {
        ...event,
        providerData: { ...event.providerData, metadata: base.metadata },
      },
    };
  if (
    status === 'finished' &&
    event.type === 'subscription.activated' &&
    event.periodStart
  ) {
    return {
      ...base,
      state: 'accepted',
      event: {
        ...event,
        paymentReceipt: {
          reference: 'nowpayments:' + row.id,
          amountCents: row.amountCents,
          currency: row.currency,
          paidAt: event.periodStart,
        },
        providerData: { ...event.providerData, ...base.metadata },
      },
    };
  }
  if (
    event.type === 'payment.failed' &&
    event.checkoutPaymentStatus === 'failed'
  )
    return {
      ...base,
      state: 'failed',
      event: {
        ...event,
        providerData:
          base.mode === 'payment'
            ? { ...event.providerData, metadata: base.metadata }
            : { ...event.providerData, ...base.metadata },
      },
    };
  return { ...base, state: 'unknown' };
}
