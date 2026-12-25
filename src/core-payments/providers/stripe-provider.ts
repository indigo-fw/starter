import { erasedCheckoutBinding } from '../lib/checkout-inspection';
import { inspectStripeCheckout } from '../lib/stripe-checkout-inspection';
import { stripeBillingInterval } from '../lib/stripe-interval';
import {
  VerifiedStripeMappingError,
  stripePlatformMode,
  stripeReview,
} from '../lib/stripe-review';
import {
  observeStripeSubscription,
  stripeSubscriptionPayment,
  stripeSubscriptionTerms,
} from '../lib/stripe-subscription-payment';
import { TRPCError } from '@trpc/server';
import type Stripe from 'stripe';
import { z } from 'zod';

import { getPaymentsDeps } from '@/core-payments/deps';
import { cardBrand, maskedCards } from '@/core-payments/lib/masked-cards';
import { assertPaymentsAllowed } from '@/core-payments/lib/payment-mode';
import {
  getOrCreateStripeCustomer,
  getStripe,
  requireStripe,
} from '@/core-payments/lib/stripe';
import { stripeCheckoutPurchaseAmounts } from '@/core-payments/lib/stripe-purchase-amounts';
import type {
  AuthorizeParams,
  AuthorizeResult,
  CaptureParams,
  CaptureResult,
  CheckoutParams,
  CheckoutResult,
  PaymentProvider,
  PreparedSubscriptionCheckout,
  RefundResult,
  SetupIntentResult,
  SubscriptionCheckoutTerms,
  VoidResult,
  WebhookEvent,
} from '@/core-payments/types/payment';
import { DiscountType } from '@/core-payments/types/payment';
import { checkoutCurrency, paymentCurrency } from '@/core/lib/payment-currency';

function referenceId(value: string | { id: string } | null | undefined) {
  return typeof value === 'string' ? value : value?.id;
}

async function currentSubscription(
  stripe: Stripe,
  event: Stripe.Event,
  ref: string | Stripe.Subscription | null | undefined,
  customer: string | { id: string } | null
) {
  const id = referenceId(ref);
  const customerId = referenceId(customer);
  if (!id || !customerId) throw new VerifiedStripeMappingError();
  const subscription = await stripe.subscriptions.retrieve(id);
  if (
    subscription.id !== id ||
    referenceId(subscription.customer) !== customerId ||
    subscription.livemode !== event.livemode
  )
    throw new VerifiedStripeMappingError();
  return { subscription, customerId };
}

function cancellation(
  subscription: Stripe.Subscription,
  providerData: Record<string, unknown>
): WebhookEvent {
  const providerCustomerId = referenceId(subscription.customer);
  if (
    !subscription.id ||
    !providerCustomerId ||
    subscription.status !== 'canceled'
  )
    throw new VerifiedStripeMappingError();
  return {
    type: 'subscription.canceled',
    providerSubscriptionId: subscription.id,
    providerCustomerId,
    organizationId: subscription.metadata?.orgId,
    status: 'canceled',
    providerData,
  };
}

function oneTimeReceipt(
  reference: string | Stripe.PaymentIntent | null,
  amountCents: number | null,
  currency: string | null,
  at: number
) {
  const id = typeof reference === 'string' ? reference : reference?.id;
  if (
    !id ||
    !Number.isSafeInteger(amountCents) ||
    (amountCents ?? 0) <= 0 ||
    !currency ||
    !/^[a-z]{3}$/.test(currency) ||
    !Number.isFinite(at)
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Verified one-time payment receipt is incomplete',
    });
  return {
    reference: id,
    amountCents: Number(amountCents),
    currency,
    paidAt: new Date(at * 1000),
  };
}

export class StripeProvider implements PaymentProvider {
  config = {
    id: 'stripe',
    name: 'Stripe',
    description: 'Credit card payments via Stripe',
    supportsRecurring: true,
    supportsOneTimePayments: true,
    supportsCustomerPortal: true,
    supportsStoredPaymentMethods: true,
    enabled: !!getStripe(),
    allowedIntervals: ['monthly', 'quarterly', 'yearly'] as (
      'monthly' | 'quarterly' | 'yearly'
    )[],
    capabilities: {
      authCapture: true,
      partialCapture: true,
      void: true,
      storedPaymentMethods: true,
      partialRefund: true,
    },
  };

  inspectCheckout(
    request: import('../types/payment').CheckoutInspectionRequest
  ) {
    return inspectStripeCheckout(requireStripe(), request);
  }

  async inspectErasedCheckout(
    request: import('../types/payment').CheckoutInspectionRequest
  ): Promise<import('../types/payment').ErasedCheckoutObservation> {
    const inspection = await this.inspectCheckout(request);
    const binding = erasedCheckoutBinding(inspection);
    const receipt = inspection.event?.paymentReceipt;
    if (inspection.state === 'accepted' && receipt)
      return {
        ...binding,
        state: 'accepted',
        interval: inspection.event?.interval,
        amountCents: receipt.amountCents,
        currency: receipt.currency,
        paymentReference: receipt.reference,
      };
    const state = inspection.state;
    return {
      ...binding,
      state: state === 'failed' || state === 'pending' ? state : 'unknown',
    };
  }
  async createCheckout(params: CheckoutParams): Promise<CheckoutResult> {
    // ── One-time payment mode ───────────────────────────────────────────
    assertPaymentsAllowed();
    if (params.mode === 'payment') {
      const stripe = requireStripe();
      const amount = params.finalPriceCents;
      if (!amount || amount <= 0)
        throw new Error('finalPriceCents is required for one-time payments');

      const sessionParams: Stripe.Checkout.SessionCreateParams = {
        mode: 'payment',
        line_items: [
          {
            price_data: {
              currency: paymentCurrency(params.currency),
              unit_amount: amount,
              product_data: { name: params.productName ?? 'Order' },
            },
            quantity: 1,
          },
        ],
        success_url: params.successUrl,
        cancel_url: params.cancelUrl,
        metadata: { ...params.metadata },
        // Copy metadata onto the payment intent so downstream charge events
        // (charge.refunded) can be routed back to the order / token pack
        payment_intent_data: { metadata: { ...params.metadata } },
      };

      if (params.customerEmail) {
        sessionParams.customer_email = params.customerEmail;
      }

      const session = await stripe.checkout.sessions.create(sessionParams);
      if (!session.url)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Processor checkout URL is missing',
        });
      return {
        url: session.url,
        transactionId: session.id,
        providerId: 'stripe',
      };
    }

    const create = await this.prepareSubscriptionCheckout(params);
    return create(params);
  }

  async prepareSubscriptionCheckout(
    terms: SubscriptionCheckoutTerms
  ): Promise<PreparedSubscriptionCheckout> {
    const { planId, interval, originalPriceCents } = terms;
    const deps = getPaymentsDeps();
    const plan = deps.getPlan(planId);
    if (!plan) throw new Error(`Plan not found: ${planId}`);

    const currency = checkoutCurrency(plan.currency, terms.currency);
    const priceId = deps.getProviderPriceId(plan, 'stripe', interval);
    if (!priceId)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Stripe membership price is not configured',
      });

    const { trialDays } = plan;
    const configuredAmount =
      interval === 'yearly'
        ? plan.priceYearly
        : interval === 'quarterly'
          ? plan.priceQuarterly
          : plan.priceMonthly;
    if (
      originalPriceCents !== undefined &&
      configuredAmount !== originalPriceCents
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Membership price changed before checkout',
      });
    const stripe = requireStripe();
    const price = await stripe.prices.retrieve(priceId);
    if (
      price.id !== priceId ||
      price.currency !== currency ||
      price.unit_amount !== configuredAmount ||
      stripeBillingInterval(price.recurring) !== interval ||
      !price.active
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Provider price differs from configured plan',
      });
    return (params) =>
      this.createPreparedSubscription(stripe, params, {
        priceId,
        currency,
        planId,
        trialDays,
        originalPriceCents,
      });
  }

  private async createPreparedSubscription(
    stripe: Stripe,
    params: Parameters<PreparedSubscriptionCheckout>[0],
    price: {
      priceId: string;
      currency: string;
      planId: string;
      trialDays?: number;
      originalPriceCents?: number;
    }
  ): Promise<CheckoutResult> {
    const customerId = await getOrCreateStripeCustomer(params.organizationId);

    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: price.priceId, quantity: 1 }],
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      allow_promotion_codes: false, // we use our own discount engine
      metadata: {
        orgId: params.organizationId,
        planId: price.planId,
        ...params.metadata,
      },
    };

    // Apply discount at the Stripe level
    if (params.discount) {
      const coupon = await this.createAdHocCoupon(
        stripe,
        params.discount,
        price.originalPriceCents,
        price.currency
      );
      if (coupon) {
        sessionParams.discounts = [{ coupon: coupon.id }];
      }

      // Trial discounts: override trial period
      if (
        params.discount.type === DiscountType.TRIAL ||
        params.discount.type === DiscountType.FREE_TRIAL
      ) {
        const trialDays = params.discount.trialDays ?? price.trialDays;
        if (trialDays && trialDays > 0) {
          sessionParams.subscription_data = {
            trial_period_days: trialDays,
          };
        }
      }
    }

    // Add default trial period if plan has trialDays and no discount-driven trial
    if (
      !sessionParams.subscription_data?.trial_period_days &&
      params.metadata?.exactFirstCharge !== 'true' &&
      price.trialDays &&
      price.trialDays > 0
    ) {
      sessionParams.subscription_data = {
        ...sessionParams.subscription_data,
        trial_period_days: price.trialDays,
      };
    }

    if (params.customerEmail) {
      sessionParams.customer_email = params.customerEmail;
    }

    const originalCheckout = z
      .string()
      .uuid()
      .safeParse(params.metadata?.billingCheckoutId);
    if (
      params.metadata?.linkOriginalCheckoutPayment === 'true' &&
      originalCheckout.success
    ) {
      sessionParams.subscription_data = {
        ...sessionParams.subscription_data,
        metadata: { billingCheckoutId: originalCheckout.data },
      };
    }
    const session = await stripe.checkout.sessions.create(sessionParams);

    if (!session.url)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Processor checkout URL is missing',
      });
    return {
      url: session.url,
      transactionId: session.id,
      providerId: 'stripe',
    };
  }

  async handleWebhook(request: Request): Promise<WebhookEvent> {
    const stripe = requireStripe();
    const body = await request.text();
    const signature = request.headers.get('stripe-signature');

    if (!signature || !process.env.STRIPE_WEBHOOK_SECRET) {
      throw new Error('Missing Stripe webhook signature or secret');
    }

    const event = stripe.webhooks.constructEvent(
      body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET
    );

    try {
      return await this.mapVerifiedEvent(event, stripe);
    } catch (error) {
      throw new VerifiedStripeMappingError(error);
    }
  }

  private async mapVerifiedEvent(
    event: Stripe.Event,
    stripe: Stripe
  ): Promise<WebhookEvent> {
    const platform = stripePlatformMode(event);
    if (
      !platform &&
      event.type !== 'charge.refunded' &&
      !event.type.startsWith('charge.dispute.')
    )
      throw new VerifiedStripeMappingError();

    // _eventId is a dedicated key for idempotency — must not collide with Stripe object fields
    const baseProviderData: Record<string, unknown> = {
      _eventId: event.id,
      _eventType: event.type,
    };

    switch (event.type) {
      case 'checkout.session.async_payment_succeeded':
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        const orgId = session.metadata?.orgId;
        if (session.payment_status === 'unpaid')
          return {
            type: 'subscription.updated',
            providerData: { ...baseProviderData, metadata: session.metadata },
          };
        if (!orgId || !session.subscription) {
          // One-time payment or store order — preserve metadata for routing
          const receipt =
            session.payment_status === 'paid'
              ? oneTimeReceipt(
                  session.payment_intent,
                  session.amount_total,
                  session.currency,
                  event.created
                )
              : undefined;
          const paymentAmounts = receipt
            ? stripeCheckoutPurchaseAmounts(session, receipt)
            : undefined;
          return {
            type: 'payment.completed',
            providerCheckoutReference: session.id,
            ...(receipt && {
              checkoutPaymentStatus: 'accepted' as const,
              paymentReceipt: receipt,
            }),
            ...(paymentAmounts && { paymentAmounts }),
            providerData: { ...baseProviderData, metadata: session.metadata },
          };
        }

        if (
          session.payment_status !== 'paid' &&
          session.payment_status !== 'no_payment_required'
        )
          throw new VerifiedStripeMappingError();

        if (session.metadata?.exactFirstCharge === 'true') {
          const checkoutId = session.metadata.billingCheckoutId;
          if (!checkoutId)
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: 'First-charge checkout reference is missing',
            });
          const inspection = await this.inspectCheckout({
            providerReference: session.id,
            expectedCheckoutId: checkoutId,
          });
          if (
            inspection.state !== 'accepted' ||
            inspection.event?.type !== 'subscription.activated' ||
            inspection.event.organizationId !== orgId ||
            inspection.metadata.billingCheckoutId !== checkoutId ||
            inspection.metadata.exactFirstCharge !== 'true'
          )
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: 'Original first-charge invoice requires reconciliation',
            });
          return {
            ...inspection.event,
            providerCheckoutReference: inspection.providerReference,
            providerData: {
              ...inspection.event.providerData,
              ...baseProviderData,
            },
          };
        }

        const subscriptionRevision = await observeStripeSubscription(
          referenceId(session.subscription)
        );
        const { subscription, customerId } = await currentSubscription(
          stripe,
          event,
          session.subscription,
          session.customer
        );
        if (
          subscription.metadata?.orgId !== undefined &&
          subscription.metadata.orgId !== orgId
        )
          throw new VerifiedStripeMappingError();
        if (
          subscription.status !== 'active' &&
          subscription.status !== 'trialing'
        )
          throw new VerifiedStripeMappingError();
        const terms = stripeSubscriptionTerms(subscription);
        if (
          !terms ||
          (session.metadata?.planId !== undefined &&
            session.metadata.planId !== terms.planId)
        )
          throw new VerifiedStripeMappingError();

        return {
          type: 'subscription.activated',
          subscriptionRevision,
          providerCheckoutReference: session.id,
          ...(session.payment_status === 'paid' && {
            checkoutPaymentStatus: 'accepted' as const,
          }),
          organizationId: orgId,
          ...terms,
          status: subscription.status,
          providerSubscriptionId: subscription.id,
          providerCustomerId: customerId,
          providerData: { ...session.metadata, ...baseProviderData },
        };
      }

      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const session = event.data.object as Stripe.Checkout.Session;
        return {
          type: 'payment.failed',
          providerCheckoutReference: session.id,
          checkoutPaymentStatus: 'failed',
          organizationId: session.metadata?.orgId,
          planId: session.metadata?.planId,
          providerData: { ...baseProviderData, metadata: session.metadata },
        };
      }
      case 'customer.subscription.updated': {
        const snapshot = event.data.object;
        const subscriptionRevision = await observeStripeSubscription(
          snapshot.id
        );
        const { subscription, customerId } = await currentSubscription(
          stripe,
          event,
          snapshot.id,
          snapshot.customer
        );
        if (
          snapshot.metadata?.orgId !== undefined &&
          subscription.metadata?.orgId !== snapshot.metadata.orgId
        )
          throw new VerifiedStripeMappingError();
        if (subscription.status === 'canceled')
          return cancellation(subscription, baseProviderData);
        const terms = stripeSubscriptionTerms(subscription);
        if (!terms) throw new VerifiedStripeMappingError();

        return {
          type: 'subscription.updated',
          providerCustomerId: customerId,
          organizationId: subscription.metadata?.orgId,
          ...terms,
          subscriptionRevision,
          status: subscription.status,
          providerSubscriptionId: subscription.id,
          cancelAtPeriodEnd: subscription.cancel_at_period_end,
          providerData: baseProviderData,
        };
      }

      case 'customer.subscription.deleted': {
        return cancellation(event.data.object, baseProviderData);
      }

      case 'charge.dispute.created':
      case 'charge.dispute.updated':
      case 'charge.dispute.closed':
      case 'charge.dispute.funds_withdrawn':
      case 'charge.dispute.funds_reinstated':
        return stripeReview(event, event.data.object);

      case 'charge.refunded': {
        const charge = event.data.object;
        const review = stripeReview(event, charge);
        if (review.reviewNotice?.kind !== 'charge.refunded')
          throw new VerifiedStripeMappingError();
        // Only a complete, undisputed one-time refund can request reversal.
        if (
          !platform ||
          charge.livemode !== event.livemode ||
          charge.amount_refunded !== charge.amount ||
          charge.disputed !== false ||
          charge.refunded !== true ||
          charge.amount_captured !== charge.amount ||
          charge.paid !== true ||
          charge.status !== 'succeeded' ||
          !charge.metadata?.type ||
          !charge.payment_intent
        )
          return review;
        return {
          type: 'payment.refunded',
          stripeRefund: review.reviewNotice,
          checkoutPaymentStatus: 'refunded',
          paymentReceipt: oneTimeReceipt(
            charge.payment_intent,
            charge.amount,
            charge.currency,
            charge.created
          ),
          providerData: {
            ...baseProviderData,
            metadata: charge.metadata,
            amountRefunded: charge.amount_refunded,
            amount: charge.amount,
          },
        };
      }

      case 'invoice.paid':
      case 'invoice.payment_succeeded': {
        const invoice = event.data.object as Stripe.Invoice;
        const reference = invoice.parent?.subscription_details?.subscription;
        const id = typeof reference === 'string' ? reference : reference?.id;
        if (
          !id ||
          !['subscription_create', 'subscription_cycle'].includes(
            invoice.billing_reason ?? ''
          )
        ) {
          return {
            type: 'subscription.updated',
            providerData: baseProviderData,
          };
        }
        const subscription = await stripe.subscriptions.retrieve(id);
        if (subscription.livemode !== event.livemode || subscription.id !== id)
          throw new VerifiedStripeMappingError();
        if (subscription.status === 'trialing') {
          return {
            type: 'subscription.updated',
            providerData: baseProviderData,
          };
        }
        try {
          return {
            ...stripeSubscriptionPayment(invoice, subscription),
            organizationId: subscription.metadata?.orgId,
            providerData: baseProviderData,
          };
        } catch (err) {
          if (!(err instanceof TRPCError) || err.code !== 'PRECONDITION_FAILED')
            throw err;
          // A verified paid invoice that is not one full single-plan cycle
          // (legacy price, add-on item, proration) is still a valid event.
          // Throwing here makes the route answer 400 and Stripe retry it for
          // days. Pass it through as a no-op update, flagged so installs that
          // fulfil from paid invoices can refuse it for reconciliation.
          return {
            type: 'subscription.updated',
            providerData: {
              ...baseProviderData,
              unreconciledPaidInvoice: invoice.id,
            },
          };
        }
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        const parent = referenceId(
          invoice.parent?.subscription_details?.subscription
        );
        const lines = invoice.lines?.data ?? [];
        const refs = new Set(
          lines.flatMap((line) => {
            const id = referenceId(line.subscription);
            return id ? [id] : [];
          })
        );
        if (parent) refs.add(parent);
        const [ref] = refs;
        const ignored: WebhookEvent = {
          type: 'subscription.updated',
          providerData: baseProviderData,
        };
        if (!ref) return ignored;
        if (
          !invoice.id ||
          refs.size !== 1 ||
          (!parent && invoice.lines.has_more)
        )
          throw new VerifiedStripeMappingError();
        const subscriptionRevision = await observeStripeSubscription(ref);
        // An old attempt can arrive after payment, cancellation or another renewal.
        const { subscription, customerId } = await currentSubscription(
          stripe,
          event,
          ref,
          invoice.customer
        );
        if (
          subscription.status !== 'past_due' ||
          referenceId(subscription.latest_invoice) !== invoice.id
        )
          return ignored;
        const [item] = subscription.items.data;
        if (
          !item ||
          subscription.items.has_more ||
          subscription.items.data.length !== 1 ||
          !Number.isSafeInteger(item.current_period_start) ||
          !Number.isSafeInteger(item.current_period_end) ||
          item.current_period_start <= 0 ||
          item.current_period_end <= item.current_period_start
        )
          throw new VerifiedStripeMappingError();
        return {
          type: 'payment.failed',
          subscriptionRevision,
          providerSubscriptionId: subscription.id,
          providerCustomerId: customerId,
          organizationId: subscription.metadata?.orgId,
          periodStart: new Date(item.current_period_start * 1000),
          periodEnd: new Date(item.current_period_end * 1000),
          status: 'past_due',
          providerData: baseProviderData,
        };
      }

      default:
        return {
          type: 'subscription.updated',
          providerData: baseProviderData,
        };
    }
  }

  private async retainedCustomer(orgId: string, customerId: string) {
    const stripe = requireStripe();
    const retained =
      await getPaymentsDeps().getActiveSubscriptionForOrg?.(orgId);
    if (
      !/^cus_[a-zA-Z0-9]{1,240}$/.test(customerId) ||
      retained?.providerCustomerId !== customerId
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Billing customer unavailable',
      });
    const customer = await stripe.customers.retrieve(customerId);
    if (
      customer.deleted ||
      customer.id !== customerId ||
      customer.metadata?.orgId !== orgId
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Billing customer unavailable',
      });

    return customer;
  }

  async createPortalSession(
    orgId: string,
    returnUrl: string,
    customerId: string
  ): Promise<string> {
    const stripe = requireStripe();
    await this.retainedCustomer(orgId, customerId);
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
    });
    if (session.customer !== customerId)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Billing portal unavailable',
      });
    await this.retainedCustomer(orgId, customerId);
    return session.url;
  }

  /**
   * Create a one-time Stripe coupon from our discount definition.
   * Returns null for discount types that don't translate to Stripe coupons (e.g. trial-only).
   */
  private async createAdHocCoupon(
    stripe: Stripe,
    discount: import('@/core-payments/types/payment').DiscountDefinition,
    originalPriceCents: number | undefined,
    currency: string
  ): Promise<Stripe.Coupon | null> {
    switch (discount.type) {
      case DiscountType.PERCENTAGE:
        if (!discount.value) return null;
        return stripe.coupons.create({
          percent_off: discount.value,
          duration: 'once',
        });

      case DiscountType.FIXED_PRICE: {
        // Fixed price = "pay this amount instead". Convert to amount_off.
        if (discount.value === undefined || !originalPriceCents) return null;
        const amountOff = originalPriceCents - discount.value;
        if (amountOff <= 0) return null;
        return stripe.coupons.create({
          amount_off: amountOff,
          currency,
          duration: 'once',
        });
      }

      case DiscountType.TRIAL:
        // Trial with reduced price for first period — use amount_off
        if (discount.trialPriceCents !== undefined && originalPriceCents) {
          const amountOff = originalPriceCents - discount.trialPriceCents;
          if (amountOff > 0) {
            return stripe.coupons.create({
              amount_off: amountOff,
              currency,
              duration: 'once',
            });
          }
        }
        return null;

      case DiscountType.FREE_TRIAL:
        // Free trial is handled via trial_period_days, no coupon needed
        return null;

      default:
        return null;
    }
  }

  // ─── Auth / Capture / Void ───────────────────────────────────────────────

  async authorize(params: AuthorizeParams): Promise<AuthorizeResult> {
    const stripe = requireStripe();
    const pi = await stripe.paymentIntents.create({
      amount: params.amountCents,
      currency: params.currency,
      customer: params.customerId,
      payment_method: params.paymentMethodId,
      capture_method: 'manual',
      confirm: !!params.paymentMethodId,
      off_session: params.offSession,
      metadata: params.metadata,
    });
    return {
      providerTxId: pi.id,
      status:
        pi.status === 'requires_capture'
          ? 'authorized'
          : pi.status === 'requires_action'
            ? 'requires_action'
            : 'failed',
      amountCents: pi.amount,
      clientSecret: pi.client_secret ?? undefined,
    };
  }

  async capture(params: CaptureParams): Promise<CaptureResult> {
    const stripe = requireStripe();
    const pi = await stripe.paymentIntents.capture(params.providerTxId, {
      ...(params.amountCents !== undefined && {
        amount_to_capture: params.amountCents,
      }),
    });
    return {
      providerTxId: pi.id,
      status: pi.status === 'succeeded' ? 'captured' : 'failed',
      capturedAmountCents: pi.amount_received,
    };
  }

  async void(providerTxId: string): Promise<VoidResult> {
    const stripe = requireStripe();
    const pi = await stripe.paymentIntents.cancel(providerTxId);
    return {
      providerTxId: pi.id,
      status: pi.status === 'canceled' ? 'voided' : 'failed',
    };
  }

  // ─── Refund ─────────────────────────────────────────────────────────────

  async refund(
    providerTxId: string,
    amountCents?: number
  ): Promise<RefundResult> {
    const stripe = requireStripe();
    try {
      const refund = await stripe.refunds.create({
        payment_intent: providerTxId,
        ...(amountCents !== undefined && { amount: amountCents }),
      });
      return {
        refundId: refund.id,
        providerTxId,
        status: refund.status === 'succeeded' ? 'succeeded' : 'pending',
        amountCents: refund.amount,
      };
    } catch {
      return {
        refundId: '',
        providerTxId,
        status: 'failed',
        amountCents: amountCents ?? 0,
      };
    }
  }

  // ─── Stored Payment Methods ─────────────────────────────────────────────

  async listPaymentMethods(orgId: string, customerId: string) {
    await this.retainedCustomer(orgId, customerId);
    const methods = await requireStripe().customers.listPaymentMethods(
      customerId,
      {
        type: 'card',
        allow_redisplay: 'always',
        limit: 20,
      }
    );
    const customer = await this.retainedCustomer(orgId, customerId);
    const invoice = customer.invoice_settings?.default_payment_method;
    const invoiceId = typeof invoice === 'string' ? invoice : invoice?.id;
    const seen = new Set<string>();
    const cards = methods.data.map((pm) => {
      const owner =
        typeof pm.customer === 'string' ? pm.customer : pm.customer?.id;
      if (
        owner !== customerId ||
        pm.type !== 'card' ||
        pm.allow_redisplay !== 'always' ||
        !pm.card ||
        !/^pm_[a-zA-Z0-9]{1,240}$/.test(pm.id) ||
        seen.has(pm.id)
      )
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Saved cards unavailable',
        });
      seen.add(pm.id);
      return {
        last4: pm.card.last4,
        brand: cardBrand(pm.card.brand),
        expiryMonth: pm.card.exp_month,
        expiryYear: pm.card.exp_year,
        invoiceDefault: pm.id === invoiceId,
      };
    });
    return maskedCards({ cards, hasMore: methods.has_more });
  }

  async createSetupIntent(customerId: string): Promise<SetupIntentResult> {
    const stripe = requireStripe();
    const si = await stripe.setupIntents.create({
      customer: customerId,
      payment_method_types: ['card'],
    });
    return {
      clientSecret: si.client_secret!,
      setupIntentId: si.id,
    };
  }

  async deletePaymentMethod(paymentMethodId: string): Promise<boolean> {
    const stripe = requireStripe();
    try {
      await stripe.paymentMethods.detach(paymentMethodId);
      return true;
    } catch {
      return false;
    }
  }
}
