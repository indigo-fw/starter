// Billing mode + token packs (side-effect: calls setBillingConfig)
import '@/config/billing';
import {
  PLANS,
  getPlan,
  getPlanByProviderPriceId,
  getProviderPriceId,
} from '@/config/plans';
import { recordCheckoutAnalyticsOrigin } from '@/core-payments/lib/checkout-analytics-origin';
import {
  getEnabledProviders,
  getProvider,
  isBillingEnabled,
} from '@/core-payments/lib/factory';
import { resolveCheckoutAnalyticsOrigin } from '@/core-payments/lib/purchase-analytics-request';
import {
  getRecentTransactionsWithOrg,
  getRevenueOverTime,
  getTransactionRevenue,
  runReconciliation,
} from '@/core-payments/lib/transaction-service';
import {
  dispatchPaymentEvent,
  registerPaymentWebhookHandler,
} from '@/core-payments/lib/webhook-registry';
/**
 * Wire core-subscriptions module dependencies to project-specific implementations.
 * Imported as a side-effect in server.ts.
 */
import { setSubscriptionsDeps } from '@/core-subscriptions/deps';
import { requireFeature } from '@/core-subscriptions/lib/feature-gate';
// ─── Reverse trial (opt-in) ────────────────────────────────────────────────
//
// To give every new signup a no-card, full-tier trial: uncomment the
// setReverseTrialConfig() call and add the two cron jobs in server.ts (see
// core-subscriptions/lib/reverse-trial.ts for the snippet). The user.created
// hook below is harmless when the config is unset (grantReverseTrialOnSignup
// is a no-op), so it stays registered unconditionally.
//
// import { setReverseTrialConfig } from '@/core-subscriptions/lib/reverse-trial';
// setReverseTrialConfig({ plan: 'pro', days: 14 });
import { grantReverseTrialOnSignup } from '@/core-subscriptions/lib/reverse-trial';
import { registerSubscriptionCheckoutPrivacy } from '@/core-subscriptions/lib/subscription-checkout-privacy';
import { grantSignupBonusTokens } from '@/core-subscriptions/lib/token-grants';
import { enqueueTemplateEmail } from '@/core/lib/email';
import { registerHook } from '@/core/lib/module/module-hooks';
import {
  NotificationCategory,
  NotificationType,
} from '@/core/types/notifications';
import { sendOrgNotification } from '@/server/lib/notifications';
import { resolveOrgId } from '@/server/lib/resolve-org';

setSubscriptionsDeps({
  getCheckoutAnalyticsOrigin: resolveCheckoutAnalyticsOrigin,
  recordCheckoutAnalyticsOrigin,
  getPlans: () => PLANS,
  getPlan,
  getPlanByProviderPriceId,
  getProviderPriceId,

  resolveOrgId(activeOrgId, userId) {
    return resolveOrgId(activeOrgId, userId);
  },

  sendOrgNotification(orgId, { title, body, type, category, actionUrl }) {
    sendOrgNotification(orgId, {
      title,
      body,
      type: (type as NotificationType) ?? NotificationType.INFO,
      category:
        (category as NotificationCategory) ?? NotificationCategory.SYSTEM,
      actionUrl,
    });
  },

  enqueueTemplateEmail(to, template, data, owner) {
    return enqueueTemplateEmail(
      to,
      template,
      data as Record<string, string>,
      owner?.locale ?? 'en',
      owner
    );
  },

  broadcastEvent(channel, type, payload) {
    import('@/server/lib/ws')
      .then(({ broadcastToChannel }) =>
        broadcastToChannel(channel, type, payload)
      )
      .catch(() => {});
  },

  // Cross-module: payment capabilities (provided by core-payments)
  getTransactionRevenue,
  getRecentTransactions: getRecentTransactionsWithOrg,
  getRevenueOverTime,
  getProvider,
  isBillingEnabled,
  getEnabledProviders,
  runReconciliation,
  dispatchPaymentEvent,
});

// Register feature gate so other modules can call runGuard('feature.require', ...)
// without importing from core-subscriptions directly.
// Type safety via HookMap - core-owned events (see @/core/lib/module/module-hooks).
registerHook('feature.require', async (orgId, feature, currentUsage) => {
  await requireFeature(orgId, feature, currentUsage as number);
});

// Route one-time 'token_pack' payments from provider webhooks to token grants
registerPaymentWebhookHandler('token_pack', async ({ event, providerId }) => {
  const { handleTokenPackWebhookEvent } =
    await import('@/core-subscriptions/lib/token-grants');
  return handleTokenPackWebhookEvent({ event, providerId });
});

registerHook('user.created', async (_user, orgId) => {
  await grantReverseTrialOnSignup(orgId);
  // One-time token credit for new orgs (no-op unless BILLING.signupBonusTokens is set)
  await grantSignupBonusTokens(orgId);
});

registerSubscriptionCheckoutPrivacy();
