import { isTestPayment, paymentMode } from '../payment-mode';
import { INOVIO } from './config';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';

import { saasPaymentTransactions as payments } from '@/core-payments/schema/payments';
import { TransactionStatus } from '@/core-payments/types/payment';
import { type DbClient, db } from '@/server/db';

/**
 * One row in saas_payment_transactions is one payment. `rawResponse` holds this
 * state and nothing else: no card number, security code or gateway dump. The expiry
 * stays only while a bank confirmation is open, because the capture has to repeat it.
 */
const text = z.string().max(500).nullish();
export const cardState = z.object({
  /**
   * created: waiting for a card. submitted and finalizing: the gateway was asked
   * to charge, so only a gateway answer may end them. challenge: the bank asks the
   * customer, nothing is captured yet. review: money moved but the terms differ.
   */
  stage: z.enum([
    'created',
    'submitted',
    'challenge',
    'finalizing',
    'settled',
    'declined',
    'review',
    'refunded',
  ]),
  /** Declined attempts so far. Part of the order reference, see `orderReference`. */
  attempt: z.number().int().min(0).max(15).default(0),
  changedAt: z.string(),
  spareToken: text,
  holder: z.object({ first: z.string(), last: z.string() }).nullish(),
  country: text,
  postalCode: text,
  expiry: text,
  customerId: text,
  cardId: text,
  p3dsTransId: text,
  p3dsProcTransId: text,
  requestId: text,
  transId: text,
  brand: text,
  last4: text,
  /** The member chose this card for renewals. The newest choice counts. */
  cardDefaultAt: z.string().nullish(),
  /** The member removed the card. A late answer must not bring its references back. */
  cardRemoved: z.boolean().nullish(),
  message: text,
  soft: z.boolean().nullish(),
  /** The gateway never received the charge, so the bank did not refuse anything. */
  outage: z.boolean().nullish(),
  settledAt: z.string().nullish(),
  /** Paid days the buyer still had elsewhere, added to the first term. */
  carryMs: z.number().int().min(0).nullish(),
  refundedCents: z.number().int().min(0).nullish(),
  refundedAt: z.string().nullish(),
  /** A partial refund on its way to the gateway. Only one at a time. */
  refundOpen: z.number().int().min(1).nullish(),
  /** Partial refunds from here that the gateway will still report back. */
  refundEchoes: z.array(z.number().int().min(1)).max(50).nullish(),
  /** The card is sealed in saas_stored_cards. No reference to it may be written here. */
  vault: z.boolean().nullish(),
  /** Set by the renewal schedule of core-subscriptions. */
  retry: z
    .object({
      failures: z.number().int().min(0),
      at: z.string().nullable(),
      revokesAccess: z.boolean(),
    })
    .nullish(),
});
export type CardState = z.infer<typeof cardState>;
export type CardPayment = typeof payments.$inferSelect & {
  state: CardState;
  request: Record<string, unknown>;
};

export function readCardPayment(
  row: typeof payments.$inferSelect | undefined
): CardPayment | null {
  if (!row || row.providerId !== INOVIO) return null;
  const state = cardState.safeParse(row.rawResponse);
  const request = z.record(z.string(), z.unknown()).safeParse(row.rawRequest);
  return state.success && request.success
    ? { ...row, state: state.data, request: request.data }
    : null;
}

/** Money going back in parts: the row stays locked, so two answers cannot count one part twice. */
export async function changeCardRefund(
  id: string,
  change: (state: CardState) => Partial<CardState> | null
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.id, id), eq(payments.providerId, INOVIO)))
      .limit(1)
      .for('update');
    const payment = readCardPayment(row);
    const patch = payment?.state.stage === 'settled' && change(payment.state);
    if (!payment || !patch) return false;
    return !!(await moveCardPayment(
      payment,
      ['settled'],
      { ...patch, stage: 'settled' },
      {},
      tx
    ));
  });
}

/** A payment belongs to the gateway account that took it. The other one would not know it. */
export const sameMode = (payment: Pick<CardPayment, 'request'>) =>
  isTestPayment(payment.request) === (paymentMode() === 'test');

export async function getCardPayment(
  id: string,
  client: DbClient = db
): Promise<CardPayment | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const [row] = await client
    .select()
    .from(payments)
    .where(and(eq(payments.id, id), eq(payments.providerId, INOVIO)))
    .limit(1);
  return readCardPayment(row);
}

/**
 * Every charge attempt needs its own reference at the gateway, or a late answer
 * for a declined card could be read as the answer for the next one. Our IDs are
 * version 4 UUIDs, so the version digit carries the attempt and the payment is
 * still found by its primary key.
 */
export function orderReference(paymentId: string, attempt: number) {
  const plain = paymentId.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{12}4[0-9a-f]{19}$/.test(plain) || attempt < 0 || attempt > 15)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Invalid card payment reference',
    });
  return plain.slice(0, 12) + attempt.toString(16) + plain.slice(13);
}
export function parseOrderReference(value: string) {
  const plain = value.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(plain)) return null;
  const id = plain.slice(0, 12) + '4' + plain.slice(13);
  return {
    paymentId: [
      id.slice(0, 8),
      id.slice(8, 12),
      id.slice(12, 16),
      id.slice(16, 20),
      id.slice(20),
    ].join('-'),
    attempt: parseInt(plain.charAt(12), 16),
  };
}

/**
 * The only way a payment changes state: compare-and-set on the stage and, inside
 * one stage, on the attempt. False means another request moved it first.
 */
export async function moveCardPayment(
  payment: Pick<CardPayment, 'id' | 'state'>,
  from: CardState['stage'][],
  patch: Partial<CardState> & { stage: CardState['stage'] },
  row: {
    status?: TransactionStatus;
    providerTxId?: string | null;
    paymentMethodId?: string | null;
  } = {},
  client: DbClient = db
): Promise<CardPayment | null> {
  const change = JSON.stringify({
    ...patch,
    changedAt: new Date().toISOString(),
  });
  const [updated] = await client
    .update(payments)
    .set({
      rawResponse: sql`${payments.rawResponse} || ${change}::jsonb`,
      ...(row.status && { status: row.status }),
      ...(row.providerTxId && { providerTxId: row.providerTxId }),
      ...(row.paymentMethodId && { paymentMethodId: row.paymentMethodId }),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(payments.id, payment.id),
        eq(payments.providerId, INOVIO),
        inArray(sql`${payments.rawResponse}->>'stage'`, from),
        sql`(${payments.rawResponse}->>'attempt')::int=${payment.state.attempt}`
      )
    )
    .returning();
  return readCardPayment(updated);
}
