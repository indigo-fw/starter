import { renewalSchema } from './card-events';
import {
  alertStaff,
  confirmCardPayment,
  declineCardPayment,
  markCardRefund,
  recordCardRefund,
  settleCardPayment,
} from './card-payment';
import {
  type CardPayment,
  getCardPayment,
  moveCardPayment,
  parseOrderReference,
  readCardPayment,
  sameMode,
} from './card-state';
import { INOVIO } from './config';
import { gatewayText } from './gateway';
import {
  blockStoredCard,
  findStoredCards,
  replaceStoredCard,
} from './stored-card';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import {
  saasSubscriptionEvents as events,
  saasPaymentTransactions as payments,
} from '@/core-payments/schema/payments';
import { sendStaffAlert } from '@/core/lib/email/staff-alert';
import { createLogger } from '@/core/lib/infra/logger';
import { type DbClient, db } from '@/server/db';

const logger = createLogger('inovio-postback');
/** Events that end a purchase or change a card on the word of the caller alone. */
const NEEDS_PROOF = [
  'CREDIT',
  'REVERSAL',
  'CHARGEBACK',
  'BLACKLIST PAYMENT NUMBER',
  'PAYMENT AAU UPDATE',
];
const record = z.record(z.string(), z.unknown());
const nested = (value: unknown) => record.safeParse(value).data ?? {};

function cents(value: string): number | null {
  if (!/^\d{1,8}(\.\d{1,4})?$/.test(value)) return null;
  const amount = Math.round(Number(value) * 100);
  return amount > 0 ? amount : null;
}

export interface InovioPostback {
  type: string;
  status: string;
  transId: string;
  reference: string;
  amountCents: number | null;
  /** A credit after which nothing of the order is left at the gateway. */
  allReturned: boolean;
  currency: string | null;
  customerId: string;
  cardId: string;
  brand: string;
  last4: string;
}

/** Accepts the JSON and the form version, with or without the EVENT wrapper. */
export function parseInovioPostback(raw: string): InovioPostback | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    const form = Object.fromEntries(new URLSearchParams(raw));
    if (Object.keys(form).length < 2) return null;
    body = form;
  }
  const outer = record.safeParse(body);
  if (!outer.success) return null;
  const event = {
    ...outer.data,
    ...nested(outer.data.EVENT),
  } as Record<string, unknown>;
  const transaction = nested(event.TRANSACTION),
    order = nested(event.PURCHASE_ORDER),
    customer = nested(event.CUSTOMER),
    card = nested(event.PAYMENT);
  const first = (...values: unknown[]) => {
    for (const value of values) {
      const text = gatewayText(value);
      if (text) return text;
    }
    return '';
  };
  const type = first(event.TYPE, event._TYPE, event['-TYPE']).toUpperCase();
  let amountCents: number | null = null;
  for (const value of [
    event.TRANS_AMOUNT,
    transaction.TRANS_AMOUNT,
    order.PO_VALUE,
    order.PO_VALUE_SETTLED,
    order.PO_VALUE_AUTHORIZED,
  ])
    amountCents ??= cents(gatewayText(value));
  // The order totals of a credit describe the sale and what is left of it. The credited
  // amount is its own negative line. More than one may include earlier credits.
  if (type === 'CREDIT') {
    const direct = first(event.TRANS_AMOUNT, transaction.TRANS_AMOUNT);
    const returned = [order.LINE_ITEM]
      .flat()
      .map((line) => gatewayText(nested(line).LI_AMOUNT))
      .filter((value) => value.startsWith('-'));
    amountCents = direct
      ? cents(direct)
      : returned.length === 1
        ? cents(returned[0]?.slice(1) ?? '')
        : null;
  }
  const left = gatewayText(order.PO_VALUE);
  const currency = first(
    event.REQUEST_CURRENCY,
    event.CURR_CODE_ALPHA,
    transaction.CURR_CODE_ALPHA,
    order.CURR_CODE_ALPHA,
    order.REQUEST_CURRENCY,
    order.CURRENCY
  ).toLowerCase();
  const last4 = first(event.PMT_L4, card.PMT_L4, card.PAYMENT_LAST4);
  return {
    type,
    status: first(
      transaction.TRANS_STATUS_NAME,
      event.TRANS_STATUS_NAME
    ).toUpperCase(),
    transId: first(transaction.TRANS_ID, event.TRANS_ID),
    reference: first(order.PO_ID_XTL, event.PO_ID_XTL, event.XTL_ORDER_ID),
    amountCents,
    allReturned: type === 'CREDIT' && /^0+(\.0+)?$/.test(left),
    currency: /^[a-z]{3}$/.test(currency) ? currency : null,
    customerId: first(event.CUST_ID, customer.CUST_ID),
    cardId: first(event.PMT_ID, card.PMT_ID, card.PAYMENT_ID),
    brand: first(event.CARD_BRAND_NAME, card.CARD_BRAND_NAME),
    last4: /^\d{4}$/.test(last4) ? last4 : '',
  };
}

/** The "Test Webhook" button of the merchant portal. */
export const isPostbackTest = (raw: string) =>
  parseInovioPostback(raw)?.type === 'VERIFY';

async function findPayment(event: InovioPostback) {
  const order = parseOrderReference(event.reference);
  if (order) {
    const payment = await getCardPayment(order.paymentId);
    if (payment) return { payment, attempt: order.attempt };
  }
  if (!event.transId) return null;
  const [row] = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.providerId, INOVIO),
        eq(payments.providerTxId, event.transId)
      )
    )
    .limit(1);
  const payment = readCardPayment(row);
  return payment ? { payment, attempt: payment.state.attempt } : null;
}

/** The card behind renewals changed at the bank, or may not be charged any more. */
async function updateStoredCard(event: InovioPostback, blocked: boolean) {
  if (!event.customerId) return false;
  const sealed = await findStoredCards(db, event.customerId);
  for (const { membership } of sealed) {
    if (blocked) await blockStoredCard(db, membership);
    else if (event.cardId)
      await replaceStoredCard(db, membership, {
        customerId: event.customerId,
        cardId: event.cardId,
      });
  }
  const change = JSON.stringify(
    blocked
      ? { cardId: null }
      : {
          ...(event.cardId && { cardId: event.cardId }),
          ...(event.brand && { brand: event.brand }),
          ...(event.last4 && { last4: event.last4 }),
        }
  );
  await db
    .update(payments)
    .set({
      rawResponse: sql`${payments.rawResponse} || ${change}::jsonb`,
      ...(blocked
        ? { paymentMethodId: null }
        : event.cardId && { paymentMethodId: event.cardId }),
    })
    .where(
      and(
        eq(payments.providerId, INOVIO),
        eq(payments.status, 'successful'),
        sql`${payments.rawResponse}->>'customerId'=${event.customerId}`
      )
    );
  return sealed.length > 0;
}

async function claimOnce(key: string, client: DbClient = db) {
  const inserted = await client
    .insert(events)
    .values({
      providerId: INOVIO,
      providerEventId: INOVIO + ':postback:' + key,
      type: 'payment.review',
      data: {},
    })
    .onConflictDoNothing()
    .returning({ id: events.id });
  return inserted.length > 0;
}

async function refund(
  payment: CardPayment,
  event: InovioPostback,
  raw: string
) {
  const forced = event.type !== 'CREDIT';
  // The holder disputes this card, so it must not be charged again anywhere.
  const renewal = renewalSchema.safeParse(payment.request.renewal).data;
  if (forced && payment.state.vault && renewal)
    await blockStoredCard(db, renewal.providerSubscriptionId);
  if (forced)
    await updateStoredCard(
      {
        ...event,
        customerId: payment.state.customerId ?? event.customerId,
      },
      true
    );
  if (forced) {
    await recordCardRefund(payment);
    return;
  }
  const { amountCents: amount, allReturned } = event;
  if (
    !event.transId ||
    (amount === null && !allReturned) ||
    (event.status && event.status !== 'APPROVED') ||
    event.currency !== payment.currency.toLowerCase()
  ) {
    await alertStaff(
      'Verify incomplete or mismatched Inovio credit at the gateway',
      payment.id
    );
    return;
  }
  const key = createHash('sha256')
    .update(JSON.stringify(['credit', payment.id, event.transId]))
    .digest('hex');
  const result = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.id, payment.id), eq(payments.providerId, INOVIO)))
      .limit(1)
      .for('update');
    const current = readCardPayment(row);
    if (!current || !sameMode(current)) return null;
    // A previous delivery may have failed after commit. Dispatch is itself idempotent.
    if (current.state.stage === 'refunded') return current;
    // Recognise receipts written before stable credit IDs were introduced.
    const legacy =
      INOVIO + ':postback:' + createHash('sha256').update(raw).digest('hex');
    const [old] = await tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(eq(events.providerId, INOVIO), eq(events.providerEventId, legacy))
      )
      .limit(1);
    if (old || !(await claimOnce(key, tx))) return null;
    const state = current.state;
    const echoes = state.refundEchoes ?? [];
    const known = amount === null ? -1 : echoes.indexOf(amount);
    const total = (state.refundedCents ?? 0) + (amount ?? 0);
    const full = allReturned || (known < 0 && total === current.amountCents);
    if (!full && known < 0 && total > current.amountCents) return 'review';
    if (!full && state.stage !== 'settled')
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Credit arrived before settlement',
      });
    const updated = full
      ? await markCardRefund(current, tx)
      : await moveCardPayment(
          current,
          ['settled'],
          {
            stage: 'settled',
            ...(known >= 0
              ? { refundEchoes: echoes.filter((_, index) => index !== known) }
              : {
                  refundedCents: total,
                  ...(state.refundOpen === amount && { refundOpen: null }),
                }),
          },
          {},
          tx
        );
    if (!updated)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Credit could not be recorded',
      });
    if (full) return updated;
    return known >= 0 || state.refundOpen === amount ? null : 'partial';
  });
  if (result === null) return;
  if (result === 'review') {
    await alertStaff(
      'Inovio credit exceeds the remaining amount. Check the payment',
      payment.id
    );
    return;
  }
  if (result !== 'partial') {
    await recordCardRefund(result);
    return;
  }
  await alertStaff(
    'Inovio credited a part of a payment. The purchase stays active',
    payment.id
  );
}

/**
 * Act on one postback. Throwing makes the route answer with an error, and Inovio sends
 * it again. The merchant account does not have to sign its calls. An unsigned result of a
 * purchase only makes us ask the gateway, see `confirmCardPayment`. Everything that takes
 * money or access back needs a signature.
 */
export async function handleInovioPostback(
  raw: string,
  signed: boolean
): Promise<string> {
  const event = parseInovioPostback(raw);
  if (!event) return 'unreadable';
  // An unsigned call may only make us ask the gateway about a payment. Anybody can send
  // one, so its alert is limited and names what to look up.
  if (!signed && NEEDS_PROOF.includes(event.type)) {
    const found = await findPayment(event);
    logger.error('Unsigned Inovio event ignored', { type: event.type });
    await sendStaffAlert(
      'inovio-webhook',
      new Error('Unsigned Inovio event ignored. Check the merchant portal'),
      undefined,
      {
        kind: 'unverified',
        diagnostics: {
          type: event.type,
          transactionId: found?.payment.id ?? 'unknown',
          gatewayId: event.transId.slice(0, 40),
        },
      }
    );
    return 'unverified';
  }
  switch (event.type) {
    case 'BLACKLIST PAYMENT NUMBER':
      await updateStoredCard(event, true);
      return 'card blocked';
    case 'PAYMENT AAU UPDATE':
      await updateStoredCard(event, false);
      return 'card updated';
    case 'SUBSCRIPTION TERMINATION':
      await alertStaff(
        'Inovio ended a membership of its own. Renewals here are not affected',
        event.transId || 'none'
      );
      return 'noted';
    case 'SUBSCRIPTION TERMINATION REQUEST':
    case 'SUBSCRIPTION USERNAME CHANGE':
    case 'SUBSCRIPTION PASSWORD CHANGE':
    case 'SUBSCRIPTION UPDATE':
    case 'CUSTOMER EMAIL CHANGE':
      return 'noted';
  }
  const found = await findPayment(event);
  if (!found) {
    // The former biller made this charge. Its card must not be charged by us either.
    if (
      ['REVERSAL', 'CHARGEBACK'].includes(event.type) &&
      (await updateStoredCard(event, true))
    ) {
      if (await claimOnce('former:' + event.type + ':' + event.transId))
        await alertStaff(
          'A payment of the former biller was disputed. The card is blocked, check the membership',
          event.transId || 'none'
        );
      return 'card blocked';
    }
    if (
      (event.type === 'PURCHASE' || event.type === 'RENEWAL') &&
      event.amountCents !== null &&
      event.transId &&
      (await claimOnce('unknown:' + event.transId))
    )
      await alertStaff(
        'Inovio reports a charge this application did not make',
        event.transId
      );
    return 'unknown payment';
  }
  const { payment, attempt } = found;
  if (!sameMode(payment)) return 'other payment mode';
  if (['REVERSAL', 'CHARGEBACK', 'CREDIT'].includes(event.type)) {
    await refund(payment, event, raw);
    return 'refund';
  }
  const status = ['PURCHASE', 'RENEWAL'].includes(event.type)
    ? 'APPROVED'
    : event.status || (event.type ? 'INFO' : event.transId ? 'APPROVED' : '');
  if (
    !signed &&
    (status === 'APPROVED' || status === 'DECLINED' || status === 'FAILED')
  ) {
    // A finished payment stays as it is without proof. A running request answers itself.
    if (!['submitted', 'finalizing', 'challenge'].includes(payment.state.stage))
      return 'noted';
    return confirmCardPayment(payment, attempt);
  }
  if (status === 'APPROVED') {
    await settleCardPayment(payment, {
      transId: event.transId,
      customerId: event.customerId,
      cardId: event.cardId,
      brand: event.brand,
      last4: event.last4,
      ...(event.amountCents !== null && {
        charged: { amountCents: event.amountCents, currency: event.currency },
      }),
    });
    return 'approved';
  }
  if (status === 'DECLINED' || status === 'FAILED') {
    // While our own request or capture is running its answer decides, and an
    // answer for an earlier card says nothing about the current one.
    if (
      attempt === payment.state.attempt &&
      payment.state.stage === 'submitted' &&
      Date.now() - Date.parse(payment.state.changedAt) > 3 * 60_000
    )
      await declineCardPayment(payment, {
        message: 'Payment declined',
        soft: false,
      });
    return 'declined';
  }
  logger.info('Postback acknowledged', { type: event.type });
  return 'noted';
}
