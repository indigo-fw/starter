import { isPrimaryBiller, paymentMark, paymentMode } from '../payment-mode';
import {
  cardPaymentReference,
  deliverCardEvents,
  renewalSchema,
} from './card-events';
import {
  buyerEmail,
  declineCardPayment,
  resolveCardPayment,
  settleCardPayment,
} from './card-payment';
import {
  type CardPayment,
  getCardPayment,
  moveCardPayment,
  orderReference,
  readCardPayment,
  sameMode,
} from './card-state';
import { INOVIO, cardReturnPath, inovioConfig } from './config';
import { InovioGateway } from './gateway';
import { defaultCard, newestCard } from './saved-cards';
import { readStoredCard } from './stored-card';
import { TRPCError } from '@trpc/server';
import { and, asc, desc, eq, gte, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { saasPaymentTransactions as payments } from '@/core-payments/schema/payments';
import {
  type RenewalChargeStatus,
  type RenewalProvider,
  TransactionStatus,
} from '@/core-payments/types/payment';
import { getServerAppUrl } from '@/lib/app-url-runtime';
import { type DbClient, db } from '@/server/db';

/** The same order always has the same ID, so one term and number cannot be charged twice. */
function chargeId(subscriptionId: string, termEnd: Date, number: number) {
  const hex = createHash('sha256')
    .update(
      ['inovio-renewal', subscriptionId, termEnd.toISOString(), number].join(
        '|'
      )
    )
    .digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    '4' + hex.slice(13, 16),
    '8' + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join('-');
}

function status(payment: CardPayment): RenewalChargeStatus {
  const { stage } = payment.state;
  return stage === 'settled' || stage === 'refunded'
    ? 'paid'
    : stage === 'declined'
      ? 'declined'
      : 'open';
}

/**
 * The card the member chose, else the one of the last settled payment for this membership.
 * Bank updates are written to it.
 */
async function storedCard(
  client: DbClient,
  organizationId: string,
  providerSubscriptionId: string
) {
  const stored = await readStoredCard(client, providerSubscriptionId);
  // A blocked card means do not charge, whatever else is saved.
  if (stored === null) return null;
  const chosen = await defaultCard(client, organizationId);
  if (chosen) return { ...chosen, vault: false };
  if (stored) return { ...stored, vault: true };
  const [row] = await client
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.organizationId, organizationId),
        eq(payments.providerId, INOVIO),
        eq(payments.status, 'successful'),
        sql`(${payments.id}=${providerSubscriptionId.slice(INOVIO.length + 1)}
          OR ${payments.rawRequest}->'renewal'->>'providerSubscriptionId'=${providerSubscriptionId})`
      )
    )
    .orderBy(desc(payments.createdAt))
    .limit(1);
  const state = readCardPayment(row)?.state;
  if (state?.cardRemoved) {
    const other = await newestCard(client, organizationId);
    return other ? { ...other, vault: false } : null;
  }
  return state?.customerId && state.cardId
    ? { customerId: state.customerId, cardId: state.cardId, vault: false }
    : null;
}

async function required(id: string) {
  const payment = await getCardPayment(id);
  if (!payment || !renewalSchema.safeParse(payment.request.renewal).success)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Renewal not found' });
  return payment;
}

export const inovioRenewals: RenewalProvider = {
  async list(tx, subscriptionId, termEnd) {
    const rows = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.providerId, INOVIO),
          sql`${payments.rawRequest}->'renewal'->>'subscriptionId'=${subscriptionId}`,
          sql`${payments.rawRequest}->'renewal'->>'termEnd'=${termEnd.toISOString()}`
        )
      )
      .orderBy(asc(payments.createdAt))
      .limit(50);
    return rows.map((row) => {
      const payment = readCardPayment(row);
      if (!payment)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Renewal charge is unreadable',
        });
      const { retry, soft, outage, changedAt } = payment.state;
      return {
        id: payment.id,
        status: status(payment),
        soft: soft ?? false,
        outage: outage ?? false,
        createdAt: payment.createdAt,
        changedAt: new Date(changedAt),
        retry: retry
          ? { ...retry, at: retry.at ? new Date(retry.at) : null }
          : null,
      };
    });
  },
  async chargeable(client, organizationId, providerSubscriptionId) {
    const [first] = await client
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.organizationId, organizationId),
          eq(payments.id, providerSubscriptionId.slice(INOVIO.length + 1))
        )
      )
      .limit(1);
    const payment = readCardPayment(first);
    // Without a first payment here the membership came from the former live biller.
    return payment ? sameMode(payment) : paymentMode() === 'live';
  },
  async hasCard(client, organizationId, providerSubscriptionId) {
    return !!(await storedCard(client, organizationId, providerSubscriptionId));
  },
  async countPaid(tx, organizationId, since) {
    const [row] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(payments)
      .where(
        and(
          eq(payments.organizationId, organizationId),
          eq(payments.providerId, INOVIO),
          eq(payments.status, 'successful'),
          gte(payments.updatedAt, since),
          sql`${payments.rawRequest}->'renewal' IS NOT NULL`
        )
      );
    return row?.total ?? 0;
  },
  async reserve(tx, order) {
    const card = await storedCard(
      tx,
      order.organizationId,
      order.providerSubscriptionId
    );
    if (!card) return null;
    const id = chargeId(order.subscriptionId, order.termEnd, order.number);
    const [created] = await tx
      .insert(payments)
      .values({
        id,
        organizationId: order.organizationId,
        userId: order.userId,
        providerId: INOVIO,
        amountCents: order.amountCents,
        currency: order.currency,
        planId: order.planId,
        interval: order.interval,
        paymentMethodId: card.vault ? null : card.cardId,
        rawRequest: {
          ...paymentMark(),
          mode: 'subscription',
          description: order.description,
          metadata: { userId: order.userId },
          renewal: {
            subscriptionId: order.subscriptionId,
            providerSubscriptionId: order.providerSubscriptionId,
            termEnd: order.termEnd.toISOString(),
          },
        },
        rawResponse: {
          stage: 'created',
          attempt: 0,
          changedAt: new Date().toISOString(),
          ...(card.vault
            ? { vault: true }
            : { customerId: card.customerId, cardId: card.cardId }),
        },
      })
      .onConflictDoNothing()
      .returning({ id: payments.id });
    return created?.id ?? null;
  },
  async charge(id) {
    if (!isPrimaryBiller())
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Only the primary biller charges renewals',
      });
    const config = inovioConfig();
    const payment = await required(id);
    if (!sameMode(payment))
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'This renewal belongs to the other payment mode',
      });
    const vault = payment.state.vault === true;
    const card = vault
      ? await readStoredCard(
          db,
          renewalSchema.parse(payment.request.renewal).providerSubscriptionId
        )
      : payment.state;
    const customerId = card?.customerId,
      cardId = card?.cardId;
    if (!customerId || !cardId) {
      // Blocked or removed after this charge was reserved. Nothing was sent, so it may end here.
      await moveCardPayment(
        payment,
        ['created'],
        { stage: 'declined', message: 'No usable card', soft: false },
        { status: TransactionStatus.FAILED }
      );
      return status(await required(id));
    }
    const claimed = await moveCardPayment(payment, ['created'], {
      stage: 'submitted',
    });
    // Somebody else is charging, or has charged, this very order.
    if (!claimed) return this.resolve(id);
    const gateway = new InovioGateway(config);
    const [buyer] = await buyerEmail(claimed);
    const reference = orderReference(claimed.id, claimed.state.attempt);
    const metadata = z
      .object({ userId: z.string() })
      .parse(claimed.request.metadata);
    let outcome: Awaited<ReturnType<InovioGateway['lookup']>> =
      await gateway.chargeStoredCard(
        {
          reference,
          amountCents: claimed.amountCents,
          currency: claimed.currency,
          customerReference: metadata.userId,
          description: String(claimed.request.description ?? 'Membership'),
          email: buyer?.email ?? '',
        },
        {
          customerId,
          cardId,
          returnUrl: new URL(cardReturnPath, getServerAppUrl()).href,
        }
      );
    if (outcome.kind === 'unknown') outcome = await gateway.lookup(reference);
    if (outcome.kind === 'approved')
      await settleCardPayment(claimed, {
        ...outcome,
        customerId: outcome.customerId ?? customerId,
        cardId: outcome.cardId ?? cardId,
      });
    else if (outcome.kind === 'declined')
      await declineCardPayment(claimed, outcome);
    return status(await required(id));
  },
  async resolve(id) {
    const payment = await required(id);
    if (payment.state.stage === 'settled')
      await deliverCardEvents(payment, 'settled');
    else if (payment.state.stage !== 'created')
      await resolveCardPayment(payment);
    return status(await required(id));
  },
  async saveRetry(tx, id, retry) {
    const payment = await getCardPayment(id, tx);
    if (!payment) return;
    await moveCardPayment(
      payment,
      ['declined'],
      {
        stage: 'declined',
        retry: { ...retry, at: retry.at?.toISOString() ?? null },
      },
      {},
      tx
    );
  },
  async lockedPrice(tx, providerSubscriptionId, interval) {
    if (!providerSubscriptionId.startsWith(cardPaymentReference('')))
      return null;
    const payment = await getCardPayment(
      providerSubscriptionId.slice(INOVIO.length + 1),
      tx
    );
    if (payment?.interval !== interval) return null;
    const price = z
      .number()
      .int()
      .positive()
      .safeParse(payment.request.lockedPriceCents);
    return price.success ? price.data : null;
  },
};
