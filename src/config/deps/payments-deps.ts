/**
 * Wire core-payments module dependencies to project-specific implementations.
 * Imported as a side-effect in server.ts.
 */
import { getEnabledProviderConfigs } from '@/config/payment-providers';
import {
  getPlan,
  getPlanByProviderPriceId,
  getProviderPriceId,
} from '@/config/plans';
import {
  purchaseAnalyticsDelivery,
  resolvePurchaseAnalyticsRequestConfig,
} from '@/config/purchase-analytics';
import { type PaymentsDeps, setPaymentsDeps } from '@/core-payments/deps';
import { registerBillingProfileLifecycle } from '@/core-payments/lib/billing-profile-lifecycle';
import { registerPurchaseAttributionPrivacy } from '@/core-payments/lib/purchase-attribution-privacy';
import { getSubscription } from '@/core-subscriptions/lib/subscription-service';
import { db } from '@/server/db';
import { resolveOrgId } from '@/server/lib/resolve-org';

registerBillingProfileLifecycle();
registerPurchaseAttributionPrivacy(db);

setPaymentsDeps({
  purchaseAnalytics: {
    delivery: purchaseAnalyticsDelivery && {
      ...purchaseAnalyticsDelivery,
      readEvidence:
        purchaseAnalyticsDelivery.readEvidence ??
        ((tx, scope) =>
          import('@/core-subscriptions/lib/checkout-purchase-evidence').then(
            (m) => m.readCorrelatedCheckoutPurchase(tx, scope)
          )),
      readAmounts:
        purchaseAnalyticsDelivery.readAmounts ??
        ((tx, evidence) =>
          import('@/core-subscriptions/lib/checkout-payment-amounts').then(
            (m) => m.readCheckoutPaymentAmounts(tx, evidence)
          )),
    },
    resolveRequest: resolvePurchaseAnalyticsRequestConfig,
    authorizeCheckout: (tx, scope) =>
      import('@/core-subscriptions/lib/checkout-analytics-access').then((m) =>
        m.authorizeCheckoutAnalyticsCapture(tx, scope)
      ),
  },
  getEnabledProviderConfigs,
  getPlan: getPlan as PaymentsDeps['getPlan'],
  getPlanByProviderPriceId:
    getPlanByProviderPriceId as PaymentsDeps['getPlanByProviderPriceId'],
  getProviderPriceId: getProviderPriceId as PaymentsDeps['getProviderPriceId'],

  resolveOrgId(activeOrgId, userId) {
    return resolveOrgId(activeOrgId, userId);
  },

  broadcastEvent(channel, type, payload) {
    import('@/server/lib/ws')
      .then(({ broadcastToChannel }) =>
        broadcastToChannel(channel, type, payload)
      )
      .catch(() => {});
  },

  // Cross-module: subscription lookup for Stripe customer reuse
  async getActiveSubscriptionForOrg(orgId) {
    const sub = await getSubscription(orgId, 'stripe');
    return sub ? { providerCustomerId: sub.providerCustomerId ?? null } : null;
  },

  // Match processor reads to the subscription row seen before the network request.
  readSubscriptionRevision: (provider, ref) =>
    import('@/core-subscriptions/lib/subscription-service').then((m) =>
      m.readSubscriptionRevision(provider, ref)
    ),

  // Reconciliation fulfils a recovered subscription payment through this seam
  // (dispatchPaymentEvent falls back to it when no one-time registry handler
  // claims the event). Lazy import: core-subscriptions is optional — remove this
  // entry if that module is not installed.
  handleSubscriptionWebhookEvent: (params) =>
    import('@/core-subscriptions/lib/webhook-handler').then((m) =>
      m.handleSubscriptionWebhookEvent(params)
    ),
});
