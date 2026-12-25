import { renewalSchema } from './card-events';
import {
  alertStaff,
  confirmCardPayment,
  declineCardPayment,
  recordCardRefund,
  settleCardPayment,
} from './card-payment';
import {
  type CardPayment,
  changeCardRefund,
  getCardPayment,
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
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import {
  saasSubscriptionEvents as events,
  saasPaymentTransactions as payments,
} from '@/core-payments/schema/payments';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';

const logger = createLogger('inovio-postback');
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
  let amountCents: number | null = null;
  for (const value of [
    event.TRANS_AMOUNT,
    transaction.TRANS_AMOUNT,
    order.PO_VALUE,
    order.PO_VALUE_SETTLED,
    order.PO_VALUE_AUTHORIZED,
  ])
    amountCents ??= cents(gatewayText(value));
  const currency = first(
    event.REQUEST_CURRENCY,
    event.CURR_CODE_ALPHA,
    order.CURR_CODE_ALPHA,
    order.REQUEST_CURRENCY
  ).toLowerCase();
  const last4 = first(event.PMT_L4, card.PMT_L4);
  return {
    type: first(event.TYPE, event._TYPE, event['-TYPE']).toUpperCase(),
    status: first(
      transaction.TRANS_STATUS_NAME,
      event.TRANS_STATUS_NAME
    ).toUpperCase(),
    transId: first(transaction.TRANS_ID, event.TRANS_ID),
    reference: first(order.PO_ID_XTL, event.PO_ID_XTL, event.XTL_ORDER_ID),
    amountCents,
    currency: /^[a-z]{3}$/.test(currency) ? currency : null,
    customerId: first(event.CUST_ID, customer.CUST_ID),
    cardId: first(event.PMT_ID, card.PMT_ID),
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

async function claimOnce(key: string) {
  const inserted = await db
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
  const already = payment.state.refundedCents ?? 0;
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
  if (payment.state.stage === 'refunded') {
    // Repeat a delivery that failed the first time.
    await recordCardRefund(payment);
    return;
  }
  const amount = event.amountCents ?? payment.amountCents;
  const { refundOpen, refundEchoes } = payment.state;
  // A part that staff sent back from here comes back as a report about it.
  const own =
    refundEchoes?.includes(amount) ||
    (refundOpen === amount && already + amount < payment.amountCents);
  if (forced || (!own && already + amount >= payment.amountCents)) {
    await recordCardRefund(payment);
    return;
  }
  if (!(await claimOnce(createHash('sha256').update(raw).digest('hex'))))
    return;
  let echo = false;
  await changeCardRefund(payment.id, (state) => {
    const echoes = state.refundEchoes ?? [];
    const known = echoes.indexOf(amount);
    if (known >= 0) {
      echo = true;
      return { refundEchoes: echoes.filter((_, index) => index !== known) };
    }
    echo = state.refundOpen === amount;
    return {
      refundedCents: (state.refundedCents ?? 0) + amount,
      ...(echo && { refundOpen: null }),
    };
  });
  if (echo) return;
  await alertStaff(
    'Inovio credited a part of a payment. The purchase stays active',
    payment.id
  );
}

/**
 * Act on one postback. Throwing makes the route answer with an error, and Inovio sends
 * it again. The merchant account does not have to sign its calls. So an unsigned call is accepted, but it cannot make a purchase paid by
 * itself: it makes us ask the gateway, see `confirmCardPayment`.
 */
export async function handleInovioPostback(
  raw: string,
  signed: boolean
): Promise<string> {
  const event = parseInovioPostback(raw);
  if (!event) return 'unreadable';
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
