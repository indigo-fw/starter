import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { getPaymentsDeps } from '@/core-payments/deps';
import {
  cancelCardPayment,
  cardPaymentView,
  payWithCard,
  payWithSavedCard,
  prepareCard,
  refundCardPayment,
} from '@/core-payments/lib/inovio/card-payment';
import { getCardPayment } from '@/core-payments/lib/inovio/card-state';
import {
  INOVIO,
  cardPagePath,
  cardReturnPath,
  inovioConfig,
  inovioConfigured,
} from '@/core-payments/lib/inovio/config';
import { inspectCardPayment } from '@/core-payments/lib/inovio/inspection';
import { inovioRenewals } from '@/core-payments/lib/inovio/renewals';
import {
  removeCard,
  savedCards,
  setDefaultCard,
} from '@/core-payments/lib/inovio/saved-cards';
import { paymentMark } from '@/core-payments/lib/payment-mode';
import { saasPaymentTransactions } from '@/core-payments/schema/payments';
import type {
  CardPageProvider,
  CheckoutInspectionRequest,
  CheckoutParams,
  CheckoutResult,
  PaymentProvider,
  RefundResult,
  WebhookEvent,
} from '@/core-payments/types/payment';
import { DiscountType } from '@/core-payments/types/payment';
import { checkoutCurrency, paymentCurrency } from '@/core/lib/payment-currency';
import { getServerAppUrl } from '@/lib/app-url-runtime';
import { db } from '@/server/db';

export { cardPagePath, cardReturnPath };

function refuse(message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}

function siteOrigin(...targets: string[]) {
  const site = new URL(getServerAppUrl());
  const local =
    process.env.NODE_ENV !== 'production' &&
    site.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname);
  if (
    (site.protocol !== 'https:' && !local) ||
    targets.some((target) => new URL(target).origin !== site.origin)
  )
    refuse('Checkout URLs must belong to the current site');
  return site.origin;
}

function subscriptionTerms(params: CheckoutParams) {
  if (params.mode === 'payment') return null;
  const plan = getPaymentsDeps().getPlan(params.planId);
  if (!plan) refuse('Plan not found');
  const regular = {
    monthly: plan.priceMonthly,
    quarterly: plan.priceQuarterly,
    yearly: plan.priceYearly,
  }[params.interval];
  if (!regular || !Number.isSafeInteger(regular) || regular <= 0)
    refuse('This billing interval has no price');
  // Without a card there is nothing to pay here. See core-subscriptions/lib/free-trial.ts.
  if (params.discount?.type === DiscountType.FREE_TRIAL)
    refuse('A free trial does not need a card payment');
  const trial =
    params.discount?.type === DiscountType.TRIAL ? params.discount : undefined;
  const price = params.finalPriceCents ?? regular;
  if (!Number.isSafeInteger(price) || price <= 0 || price > regular)
    refuse('Invalid membership price');
  if (trial && (!trial.trialDays || price !== trial.trialPriceCents))
    refuse('Invalid trial terms');
  return {
    plan,
    regular,
    price,
    // A fixed price was always sold as the price of every renewal.
    renewal:
      params.discount?.type === DiscountType.FIXED_PRICE
        ? price
        : (trial?.renewalPriceCents ?? regular),
    trial: trial?.trialDays
      ? {
          days: trial.trialDays,
          ...(trial.trialTokens !== undefined && { tokens: trial.trialTokens }),
        }
      : undefined,
    currency: checkoutCurrency(plan.currency, params.currency),
  };
}

export class InovioProvider implements PaymentProvider {
  config = {
    id: INOVIO,
    name: 'Card',
    description: 'Visa and Mastercard',
    supportsRecurring: true,
    supportsOneTimePayments: true,
    capabilities: { partialRefund: true },
    renewedByApp: true as const,
    enabled: inovioConfigured(),
    allowedIntervals: ['monthly', 'quarterly', 'yearly'] as (
      'monthly' | 'quarterly' | 'yearly'
    )[],
  };

  async createCheckout(params: CheckoutParams): Promise<CheckoutResult> {
    inovioConfig();
    const origin = siteOrigin(params.successUrl, params.cancelUrl);
    const metadata = z
      .object({ userId: z.uuid(), billingCheckoutId: z.uuid() })
      .catchall(z.string().max(512))
      .safeParse(params.metadata);
    if (!metadata.success) refuse('Card checkout needs its buyer');
    const terms = subscriptionTerms(params);
    const amount = terms ? terms.price : params.finalPriceCents;
    const organizationId =
      params.mode === 'payment' ? metadata.data.orgId : params.organizationId;
    if (
      !organizationId ||
      !amount ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      amount > 999999
    )
      refuse('Invalid card payment');
    const [created] = await db
      .insert(saasPaymentTransactions)
      .values({
        organizationId,
        userId: metadata.data.userId,
        providerId: INOVIO,
        amountCents: amount,
        currency: terms?.currency ?? paymentCurrency(params.currency),
        planId: params.mode === 'payment' ? null : params.planId,
        interval: params.mode === 'payment' ? null : params.interval,
        discountCodeId: metadata.data.discountCodeId ?? null,
        discountAmountCents: terms ? terms.regular - terms.price : 0,
        rawRequest: {
          ...paymentMark(),
          mode: params.mode === 'payment' ? 'payment' : 'subscription',
          description:
            params.mode === 'payment'
              ? (params.productName ?? 'Purchase')
              : `${terms?.plan.name} (${params.interval})`,
          successUrl: params.successUrl,
          cancelUrl: params.cancelUrl,
          ...(terms && {
            ...(terms.trial && { trial: terms.trial }),
            renewalPriceCents: terms.renewal,
            // Without a lock a renewal follows the plan price of its day.
            ...(terms.renewal !== terms.regular && {
              lockedPriceCents: terms.renewal,
            }),
          }),
          metadata: metadata.data,
        },
        rawResponse: {
          stage: 'created',
          attempt: 0,
          changedAt: new Date().toISOString(),
        },
      })
      .returning({ id: saasPaymentTransactions.id });
    if (!created) refuse('Card payment could not be created');
    return {
      url: origin + cardPagePath + created.id,
      transactionId: created.id,
      providerId: INOVIO,
    };
  }

  cardPage: CardPageProvider = {
    view: cardPaymentView,
    prepare: prepareCard,
    pay: (id, buyer, card) =>
      payWithCard(id, buyer, card, siteOrigin() + cardReturnPath),
    payWithSaved: (id, buyer, card) =>
      payWithSavedCard(id, buyer, card, siteOrigin() + cardReturnPath),
    cancel: cancelCardPayment,
    savedCards,
    setDefaultCard,
    removeCard,
  };

  renewals = inovioRenewals;

  /** Inovio's calls have their own route and are not a single event, see lib/inovio/postback.ts. */
  handleWebhook(): Promise<WebhookEvent> {
    return Promise.reject(
      new TRPCError({
        code: 'NOT_IMPLEMENTED',
        message: 'Inovio postbacks use their own route',
      })
    );
  }

  inspectCheckout(request: CheckoutInspectionRequest) {
    return inspectCardPayment(request);
  }

  async refund(id: string, amountCents?: number): Promise<RefundResult> {
    const payment = await getCardPayment(id);
    if (!payment) refuse('Card payment not found');
    const { result, amountCents: refunded } = await refundCardPayment(
      id,
      amountCents
    );
    return {
      refundId: id,
      providerTxId: payment.state.transId ?? id,
      status:
        result === 'refunded'
          ? 'succeeded'
          : result === 'unknown'
            ? 'pending'
            : 'failed',
      amountCents: refunded,
    };
  }
}
