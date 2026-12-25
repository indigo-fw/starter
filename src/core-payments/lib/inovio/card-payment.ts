import { deliverCardEvents, renewalSchema, trialTerms } from './card-events';
import {
  type CardPayment,
  type CardState,
  changeCardRefund,
  getCardPayment,
  moveCardPayment,
  orderReference,
  sameMode,
} from './card-state';
import { INOVIO, INOVIO_API_VERSION, inovioConfig } from './config';
import { type ChargeOutcome, InovioGateway, type OrderTerms } from './gateway';
import { eraseCard, savedCard } from './saved-cards';
import { cardTokenCredentials } from './signature';
import { replaceStoredCard } from './stored-card';
import { TRPCError } from '@trpc/server';
import { and, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';

import { getPaymentsDeps } from '@/core-payments/deps';
import { saasPaymentTransactions as payments } from '@/core-payments/schema/payments';
import { TransactionStatus } from '@/core-payments/types/payment';
import { sendStaffAlert } from '@/core/lib/email/staff-alert';
import { createLogger } from '@/core/lib/infra/logger';
import { type DbClient, db } from '@/server/db';

const logger = createLogger('inovio-payments');

const MINUTE = 60_000;
/** An unused card page or an unfinished bank confirmation ends after this time. */
export const CARD_PAGE_MS = 30 * MINUTE;
const MAX_DECLINES = 3;
const MAX_DAILY_DECLINES = 6;

const browserInput = z
  .object({
    language: z.string().max(16),
    userAgent: z.string().max(512),
    accept: z.string().max(256),
    colorDepth: z.string().max(4),
    screenHeight: z.string().max(6),
    screenWidth: z.string().max(6),
    timeZone: z.string().max(64),
  })
  .partial()
  .default({});

export const cardInput = z
  .object({
    // The browser sends the card number straight to Inovio and gets these IDs.
    token: z.string().regex(/^[A-Za-z0-9-]{16,128}$/),
    spareToken: z.string().regex(/^[A-Za-z0-9-]{16,128}$/),
    /**
     * Inovio wants the security code again with the token. It goes into that one request
     * and nowhere else: never into a row, a job, a log, an audit entry or an answer.
     */
    code: z.string().regex(/^\d{3}$/),
    expiry: z.string().regex(/^(0[1-9]|1[0-2])20\d{2}$/),
    deviceReferenceId: z.string().max(128).optional(),
    holder: z
      .string()
      .trim()
      .min(2)
      .max(100)
      // A card number typed into the name field must not reach us either.
      .refine((value) => !/\d{6}/.test(value.replace(/[\s-]/g, ''))),
    country: z.string().regex(/^[A-Z]{2}$/),
    postalCode: z.string().trim().max(16),
    state: z.string().trim().max(32).optional(),
    browser: browserInput,
  })
  .strict();
export type CardInput = z.infer<typeof cardInput>;

/** A card of an earlier payment, named by that payment. */
export const savedCardInput = z
  .object({
    id: z.uuid(),
    deviceReferenceId: z.string().max(128).optional(),
    browser: browserInput,
  })
  .strict();
export type SavedCardInput = z.infer<typeof savedCardInput>;

export interface CardPaymentView {
  checkoutId: string;
  status: 'open' | 'confirming' | 'paid' | 'failed' | 'refunded';
  message: string | null;
  amountCents: number;
  currency: string;
  description: string;
  /** Null for one payment that does not renew. */
  renews: { interval: string; amountCents: number } | null;
  /** Set when the first payment buys a shorter trial term. */
  trialDays?: number;
  successUrl: string;
  cancelUrl: string;
  /** What is bought, for a page that offers another way to pay for it. */
  planId: string | null;
  packId: string | null;
}
export type PayResult =
  | { status: 'paid' | 'confirming' | 'failed'; message: string | null }
  | { status: 'declined'; message: string }
  | { status: 'challenge'; url: string; fields: Record<string, string> };

const requestSchema = z.object({
  mode: z.enum(['subscription', 'payment']),
  description: z.string(),
  successUrl: z.string(),
  cancelUrl: z.string(),
  renewalPriceCents: z.number().int().positive().optional(),
  trial: trialTerms.optional(),
  metadata: z
    .object({ userId: z.uuid(), billingCheckoutId: z.uuid() })
    .catchall(z.string()),
});

/** Throws before anything is sent when this installation may not reach that account. */
function gatewayFor(payment: CardPayment) {
  const config = inovioConfig();
  if (!sameMode(payment))
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'This payment belongs to the other payment mode',
    });
  return new InovioGateway(config);
}

function unavailable(): never {
  throw new TRPCError({ code: 'NOT_FOUND', message: 'Payment not found' });
}

/** The buyer who opened the checkout, and nobody else in the same account. */
async function ownPayment(id: string, userId: string) {
  const payment = await getCardPayment(id);
  const request = requestSchema.safeParse(payment?.request);
  if (!payment || !request.success || request.data.metadata.userId !== userId)
    unavailable();
  return { payment, request: request.data };
}

function terms(
  payment: CardPayment,
  email: string,
  attempt = payment.state.attempt
): OrderTerms {
  return {
    reference: orderReference(payment.id, attempt),
    amountCents: payment.amountCents,
    currency: payment.currency,
    customerReference:
      z
        .record(z.string(), z.unknown())
        .catch({})
        .parse(payment.request.metadata)
        .userId?.toString() ?? payment.organizationId,
    description: String(payment.request.description ?? 'Purchase'),
    email,
  };
}

export async function cardPaymentView(
  id: string,
  userId: string
): Promise<CardPaymentView> {
  const { payment, request } = await ownPayment(id, userId);
  const { stage, message } = payment.state;
  const expired =
    stage === 'created' &&
    payment.createdAt.getTime() + CARD_PAGE_MS < Date.now();
  return {
    checkoutId: request.metadata.billingCheckoutId,
    status:
      stage === 'settled'
        ? 'paid'
        : stage === 'refunded'
          ? 'refunded'
          : stage === 'declined' || expired
            ? 'failed'
            : stage === 'created'
              ? 'open'
              : 'confirming',
    message: message ?? null,
    amountCents: payment.amountCents,
    currency: payment.currency,
    description: request.description,
    renews:
      request.mode === 'subscription' && payment.interval
        ? {
            interval: payment.interval,
            amountCents: request.renewalPriceCents ?? payment.amountCents,
          }
        : null,
    ...(request.trial && { trialDays: request.trial.days }),
    successUrl: request.successUrl,
    cancelUrl: request.cancelUrl,
    planId: payment.planId,
    packId: request.metadata.packId ?? null,
  };
}

/** Everything the browser needs to exchange the card for two one-time tokens. */
export async function prepareCard(
  id: string,
  userId: string,
  savedCardId?: string
) {
  const { payment } = await ownPayment(id, userId);
  if (
    payment.state.stage !== 'created' ||
    payment.createdAt.getTime() + CARD_PAGE_MS < Date.now()
  )
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'This payment is no longer waiting for a card',
    });
  const gateway = gatewayFor(payment);
  const config = inovioConfig();
  const device = await gateway.deviceCheck(
    savedCardId
      ? await savedCard(
          { organizationId: payment.organizationId, userId },
          savedCardId
        )
      : undefined
  );
  return {
    tokenUrl: config.apiBase + '/token_service.cfm',
    apiVersion: INOVIO_API_VERSION,
    site: config.site,
    // The second token finishes a bank confirmation when the first one is spent.
    credentials: [cardTokenCredentials(config), cardTokenCredentials(config)],
    device,
  };
}

async function guardDeclines(payment: CardPayment) {
  const [row] = await db
    .select({
      total: sql<number>`coalesce(sum((${payments.rawResponse}->>'attempt')::int),0)::int`,
    })
    .from(payments)
    .where(
      and(
        eq(payments.organizationId, payment.organizationId),
        eq(payments.providerId, INOVIO),
        gte(payments.createdAt, new Date(Date.now() - 24 * 60 * MINUTE)),
        sql`${payments.rawRequest}->'renewal' IS NULL`
      )
    );
  // Repeated declines cost the merchant account its standing with the banks.
  if ((row?.total ?? 0) >= MAX_DAILY_DECLINES)
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message:
        'Too many declined attempts today. Try again tomorrow or contact support.',
    });
}

interface Buyer {
  userId: string;
  email: string;
}

export async function payWithCard(
  id: string,
  buyer: Buyer,
  raw: CardInput,
  returnUrl: string
): Promise<PayResult> {
  const input = cardInput.parse(raw);
  const [first = input.holder, ...rest] = input.holder.split(/\s+/);
  const holder = { first, last: rest.join(' ') || '.' };
  return charge(id, buyer, async () => ({
    known: {
      spareToken: input.spareToken,
      holder,
      country: input.country,
      postalCode: input.postalCode,
      expiry: input.expiry,
    },
    send: (gateway, order, startsMembership) =>
      gateway.chargeToken(order, {
        token: input.token,
        code: input.code,
        expiry: input.expiry,
        deviceReferenceId: input.deviceReferenceId,
        holder,
        country: input.country,
        postalCode: input.postalCode,
        state: input.state,
        browser: input.browser,
        startsMembership,
        returnUrl,
      }),
  }));
}

export async function payWithSavedCard(
  id: string,
  buyer: Buyer,
  raw: SavedCardInput,
  returnUrl: string
): Promise<PayResult> {
  const input = savedCardInput.parse(raw);
  return charge(id, buyer, async (payment) => {
    const { customerId, cardId, brand, last4 } = await savedCard(
      { organizationId: payment.organizationId, userId: buyer.userId },
      input.id
    );
    return {
      known: { customerId, cardId, brand, last4 },
      send: (gateway, order, startsMembership) =>
        gateway.chargeSavedCard(order, {
          customerId,
          cardId,
          deviceReferenceId: input.deviceReferenceId,
          browser: input.browser,
          startsMembership,
          returnUrl,
        }),
    };
  });
}

/** One claim, one charge. Every other click finds the payment already taken. */
async function charge(
  id: string,
  buyer: Buyer,
  read: (payment: CardPayment) => Promise<{
    known: Partial<CardState>;
    send: (
      gateway: InovioGateway,
      order: OrderTerms,
      startsMembership: boolean
    ) => Promise<ChargeOutcome>;
  }>
): Promise<PayResult> {
  const { payment, request } = await ownPayment(id, buyer.userId);
  if (
    payment.state.stage === 'created' &&
    payment.createdAt.getTime() + CARD_PAGE_MS < Date.now()
  ) {
    await expireCardPayment(payment);
    return {
      status: 'failed',
      message: 'This payment page has expired. Start again from billing.',
    };
  }
  const gateway = gatewayFor(payment);
  await guardDeclines(payment);
  const card = await read(payment);
  const claimed = await moveCardPayment(payment, ['created'], {
    ...card.known,
    // A card removed during an earlier attempt says nothing about this one.
    cardRemoved: null,
    stage: 'submitted',
    message: null,
  });
  if (!claimed) return currentResult(id);

  const outcome = await card.send(
    gateway,
    terms(claimed, buyer.email),
    request.mode === 'subscription'
  );
  if (outcome.kind !== 'challenge') return conclude(claimed, outcome, gateway);
  const waiting = await moveCardPayment(claimed, ['submitted'], {
    stage: 'challenge',
    customerId: outcome.customerId ?? claimed.state.customerId,
    cardId: outcome.cardId ?? claimed.state.cardId,
    p3dsTransId: outcome.transId,
    p3dsProcTransId: outcome.procTransId,
    requestId: outcome.requestId,
  });
  if (!waiting) return currentResult(id);
  return {
    status: 'challenge',
    url: outcome.url,
    fields: { ...(outcome.jwt && { JWT: outcome.jwt }), MD: payment.id },
  };
}

/** The bank sends the browser back here. Anyone can replay it, so the claim allows one capture. */
export async function finishCardChallenge(
  id: string,
  paRes: string
): Promise<PayResult> {
  const payment = await getCardPayment(id);
  if (!payment) unavailable();
  if (payment.state.stage !== 'challenge') return currentResult(id);
  const gateway = gatewayFor(payment);
  const [buyer] = await buyerEmail(payment);
  const claimed = await moveCardPayment(payment, ['challenge'], {
    stage: 'finalizing',
  });
  if (!claimed) return currentResult(id);
  const s = claimed.state;
  const outcome = await gateway.finishChallenge(
    terms(claimed, buyer?.email ?? ''),
    {
      paRes,
      customerId: s.customerId ?? null,
      cardId: s.cardId ?? null,
      transId: s.p3dsTransId ?? null,
      procTransId: s.p3dsProcTransId ?? null,
      requestId: s.requestId ?? null,
      spareToken: s.spareToken ?? null,
      holder: s.holder ?? { first: 'Valued', last: 'Customer' },
      country: s.country ?? '',
      postalCode: s.postalCode ?? '',
      expiry: s.expiry ?? null,
    }
  );
  return conclude(
    claimed,
    outcome.kind === 'challenge' ? { kind: 'unknown' } : outcome,
    gateway
  );
}

export async function buyerEmail(payment: CardPayment) {
  const userId = z
    .object({ userId: z.uuid() })
    .safeParse(payment.request.metadata);
  if (!userId.success) return [];
  const { user } = await import('@/server/db/schema/auth');
  return db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId.data.userId))
    .limit(1);
}

async function currentResult(id: string): Promise<PayResult> {
  const payment = await getCardPayment(id);
  if (!payment) unavailable();
  const { stage, message } = payment.state;
  return stage === 'settled'
    ? { status: 'paid', message: null }
    : stage === 'declined' || stage === 'refunded'
      ? { status: 'failed', message: message ?? null }
      : stage === 'created' && message
        ? { status: 'declined', message }
        : { status: 'confirming', message: null };
}

async function conclude(
  payment: CardPayment,
  first: Exclude<ChargeOutcome, { kind: 'challenge' }>,
  gateway: InovioGateway
): Promise<PayResult> {
  let outcome: ChargeOutcome | { kind: 'absent' } = first;
  if (outcome.kind === 'unknown')
    // The answer was lost, the charge maybe not. Ask once, never charge again.
    outcome = await gateway.lookup(
      orderReference(payment.id, payment.state.attempt)
    );
  if (outcome.kind === 'approved') {
    await settleCardPayment(payment, outcome);
    return currentResult(payment.id);
  }
  if (outcome.kind === 'declined') {
    await declineCardPayment(payment, outcome);
    return currentResult(payment.id);
  }
  return { status: 'confirming', message: null };
}

/**
 * Money arrived. `charged` is what the gateway says it took; a difference is
 * kept for a person instead of being delivered. A signed approval that comes
 * after we gave the payment up still counts, because the customer did pay.
 */
export async function settleCardPayment(
  payment: CardPayment,
  proof: {
    transId?: string | null;
    customerId?: string | null;
    cardId?: string | null;
    brand?: string | null;
    last4?: string | null;
    charged?: { amountCents: number; currency: string | null };
  }
): Promise<boolean> {
  const { charged } = proof;
  const vault = payment.state.vault === true;
  const known = {
    ...(proof.transId && { transId: proof.transId }),
    ...(!vault && proof.customerId && { customerId: proof.customerId }),
    ...(!vault && proof.cardId && { cardId: proof.cardId }),
    ...(proof.brand && { brand: proof.brand }),
    ...(proof.last4 && { last4: proof.last4 }),
  };
  const row = {
    providerTxId: proof.transId,
    paymentMethodId: vault ? null : proof.cardId,
  };
  const open: CardState['stage'][] = [
    'created',
    'submitted',
    'challenge',
    'finalizing',
    'declined',
    'review',
  ];
  if (
    charged &&
    (charged.amountCents !== payment.amountCents ||
      (charged.currency !== null && charged.currency !== payment.currency))
  ) {
    const held = await moveCardPayment(
      payment,
      open.filter((stage) => stage !== 'review'),
      { ...known, stage: 'review', expiry: null },
      row
    );
    if (held)
      await alertStaff(
        'Card payment amount differs from the order',
        payment.id
      );
    return false;
  }
  const late = payment.state.stage === 'declined';
  const settled = await moveCardPayment(
    payment,
    open,
    {
      ...known,
      stage: 'settled',
      settledAt: new Date().toISOString(),
      message: null,
      spareToken: null,
      holder: null,
      country: null,
      postalCode: null,
      expiry: null,
      carryMs: await carriedTime(payment),
    },
    { ...row, status: TransactionStatus.SUCCESSFUL }
  );
  if (settled) {
    // The member removed the card while this charge was running.
    if (settled.state.cardRemoved)
      await eraseCard(db, eq(payments.id, settled.id));
    const renewal = renewalSchema.safeParse(payment.request.renewal).data;
    if (vault && renewal && proof.customerId && proof.cardId)
      await replaceStoredCard(db, renewal.providerSubscriptionId, {
        customerId: proof.customerId,
        cardId: proof.cardId,
      });
    if (late)
      await alertStaff(
        'Card payment was approved after it had been closed as failed',
        payment.id
      );
    return deliverCardEvents(settled, 'settled');
  }
  // Another answer settled it first. Its delivery may still have failed.
  const current = await getCardPayment(payment.id);
  if (
    proof.transId &&
    current?.state.transId &&
    current.state.transId !== proof.transId
  )
    await alertStaff('One order was charged twice, refund one', payment.id);
  if (current?.state.stage !== 'settled') return false;
  // A postback can settle before the charge answer brings the card for renewals.
  if (
    !vault &&
    proof.cardId &&
    proof.customerId &&
    !current.state.cardId &&
    !current.state.cardRemoved
  )
    await moveCardPayment(
      current,
      ['settled'],
      { ...known, stage: 'settled' },
      row
    );
  return deliverCardEvents(current, 'settled');
}

async function carriedTime(payment: CardPayment) {
  if (
    payment.request.mode === 'payment' ||
    payment.request.renewal !== undefined
  )
    return 0;
  const left = await getPaymentsDeps().getPaidTimeElsewhere?.(
    payment.organizationId
  );
  return left && Number.isSafeInteger(left) && left > 0 ? left : 0;
}

/** A decline leaves the page open for another card until the limit is reached. */
export async function declineCardPayment(
  payment: CardPayment,
  decline: { message: string; soft: boolean; outage?: boolean }
) {
  const attempt = payment.state.attempt + 1;
  const renewal = payment.request.renewal !== undefined;
  const final = renewal || attempt >= MAX_DECLINES;
  const closed = await moveCardPayment(
    payment,
    ['submitted', 'finalizing', 'challenge'],
    {
      stage: final ? 'declined' : 'created',
      attempt,
      message: decline.message,
      soft: decline.soft,
      outage: decline.outage ?? false,
      spareToken: null,
      holder: null,
      country: null,
      postalCode: null,
      expiry: null,
      customerId: null,
      cardId: null,
      brand: null,
      last4: null,
      p3dsTransId: null,
      p3dsProcTransId: null,
      requestId: null,
    },
    final ? { status: TransactionStatus.FAILED } : {}
  );
  if (closed && final) await deliverCardEvents(closed, 'failed');
  return closed;
}

/** Nothing was captured in these stages, so closing them cannot lose a payment. */
export async function expireCardPayment(payment: CardPayment) {
  const closed = await moveCardPayment(
    payment,
    ['created', 'challenge'],
    {
      stage: 'declined',
      message: 'The payment was not completed',
      spareToken: null,
      holder: null,
      country: null,
      postalCode: null,
      expiry: null,
    },
    { status: TransactionStatus.FAILED }
  );
  if (closed) await deliverCardEvents(closed, 'failed');
  return closed;
}

/** The buyer chose another offer. A charge that is on its way wins over this. */
export async function cancelCardPayment(id: string, userId: string) {
  const { payment } = await ownPayment(id, userId);
  return !!(await expireCardPayment(payment));
}

/** Full refund or chargeback, whoever started it. */
export async function markCardRefund(payment: CardPayment, tx: DbClient) {
  return moveCardPayment(
    payment,
    // A refund can overtake its approval. The late approval must then find a closed payment.
    [
      'created',
      'submitted',
      'challenge',
      'finalizing',
      'declined',
      'review',
      'settled',
    ],
    {
      stage: 'refunded',
      expiry: null,
      refundedAt: new Date().toISOString(),
      refundedCents: payment.amountCents,
    },
    { status: TransactionStatus.REFUNDED },
    tx
  );
}

export async function recordCardRefund(payment: CardPayment) {
  const reversed =
    payment.state.stage === 'refunded'
      ? payment
      : await markCardRefund(payment, db);
  const current = reversed ?? (await getCardPayment(payment.id));
  if (current?.state.stage !== 'refunded') return false;
  return deliverCardEvents(
    current,
    current.state.settledAt ? 'refunded' : 'failed'
  );
}

/**
 * Staff refund, of everything that is left or of a part. Marked only after Inovio confirms it.
 * A part leaves the purchase active. The last part ends it like a full refund.
 */
export async function refundCardPayment(id: string, amountCents?: number) {
  const refuse = (message: string): never => {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
  };
  const payment = await getCardPayment(id);
  if (!payment || payment.state.stage !== 'settled' || !payment.state.transId)
    return refuse('Only a settled card payment can be refunded');
  const { transId } = payment.state;
  const gateway = gatewayFor(payment);
  let amount = 0;
  let last = false;
  let unconfirmed = false;
  const reserved = await changeCardRefund(id, (state) => {
    const left = payment.amountCents - (state.refundedCents ?? 0);
    amount = amountCents ?? left;
    last = amount === left;
    unconfirmed = !!state.refundOpen;
    return unconfirmed || amount < 1 || amount > left
      ? null
      : { refundOpen: amount };
  });
  if (!reserved)
    return refuse(
      unconfirmed
        ? 'An earlier refund of this payment is not confirmed yet. Check it at Inovio. If it is missing there, send it there, and it is counted here.'
        : 'Less than this is left to refund.'
    );
  const result = await gateway.refund(transId, amount);
  if (result === 'refunded' && last) await recordCardRefund(payment);
  // Without an answer the money may be on its way. Only the report of the gateway may
  // close this refund, because a second one could send the same money twice.
  else if (result !== 'unknown')
    await changeCardRefund(id, (state) =>
      // The report of the gateway can arrive before its answer.
      result !== 'refunded' || !state.refundOpen
        ? { refundOpen: null }
        : {
            refundOpen: null,
            refundedCents: (state.refundedCents ?? 0) + amount,
            refundEchoes: [...(state.refundEchoes ?? []), amount],
          }
    );
  if (result === 'unknown')
    await alertStaff('A refund got no answer, check it at Inovio', id);
  return { result, amountCents: amount };
}

/** Resolve one payment whose outcome is open. Asks the gateway, never charges. */
export async function resolveCardPayment(
  payment: CardPayment
): Promise<CardPayment | null> {
  const { stage, changedAt, attempt } = payment.state;
  const age = Date.now() - Date.parse(changedAt);
  if (stage === 'created' || stage === 'challenge') {
    if (Date.now() - payment.createdAt.getTime() > CARD_PAGE_MS)
      await expireCardPayment(payment);
  } else if (
    (stage === 'submitted' || stage === 'finalizing') &&
    // The charge request itself may take two minutes.
    age > 3 * MINUTE
  ) {
    if (!sameMode(payment)) return payment;
    const found = await gatewayFor(payment).lookup(
      orderReference(payment.id, attempt)
    );
    if (found.kind === 'approved') await settleCardPayment(payment, found);
    else if (found.kind === 'declined')
      await declineCardPayment(payment, found);
    else if (found.kind === 'absent' && age > 15 * MINUTE)
      await declineCardPayment(payment, {
        message: 'The payment did not reach the gateway',
        soft: false,
        outage: true,
      });
    else if (age > 24 * 60 * MINUTE)
      await alertStaff(
        'Card payment has no known outcome after a day',
        payment.id
      );
  }
  return getCardPayment(payment.id);
}

/**
 * An unsigned postback proves nothing, and the order reference in it is known to the
 * buyer. It only makes us ask the gateway, whose own answer then counts.
 */
export async function confirmCardPayment(
  payment: CardPayment,
  attempt: number
): Promise<'approved' | 'declined' | 'unknown'> {
  const found = await gatewayFor(payment).lookup(
    orderReference(payment.id, attempt)
  );
  if (found.kind === 'approved') {
    await settleCardPayment(payment, found);
    return 'approved';
  }
  if (found.kind !== 'declined') return 'unknown';
  if (
    attempt === payment.state.attempt &&
    payment.state.stage === 'submitted' &&
    Date.now() - Date.parse(payment.state.changedAt) > 3 * MINUTE
  )
    await declineCardPayment(payment, found);
  return 'declined';
}

export async function alertStaff(message: string, transactionId: string) {
  logger.error(message, { transactionId });
  await sendStaffAlert('inovio-payment', new Error(message), undefined, {
    kind: 'money-event',
    diagnostics: { transactionId },
  });
}
