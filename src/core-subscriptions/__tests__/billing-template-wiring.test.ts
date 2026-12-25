import { expect, it, vi } from 'vitest';

import type { SubscriptionsDeps } from '@/core-subscriptions/deps';

const state = vi.hoisted(() => ({
  deps: null as SubscriptionsDeps | null,
  provider: vi.fn(async () => null),
  configs: vi.fn(() => []),
  enabled: vi.fn(() => true),
  privacy: vi.fn(),
  dispatch: vi.fn(async () => {}),
}));
vi.mock('@/config/billing', () => ({}));
vi.mock('@/config/plans', () => ({
  PLANS: [],
  getPlan: vi.fn(),
  getPlanByProviderPriceId: vi.fn(),
  getProviderPriceId: vi.fn(),
}));
vi.mock('@/core-payments/lib/factory', () => ({
  getProvider: state.provider,
  getEnabledProviders: state.configs,
  isBillingEnabled: state.enabled,
}));
vi.mock('@/core-payments/lib/transaction-service', () => ({
  getTransactionRevenue: vi.fn(),
  getRecentTransactionsWithOrg: vi.fn(),
  getRevenueOverTime: vi.fn(),
  runReconciliation: vi.fn(),
}));
vi.mock('@/core-payments/lib/webhook-registry', () => ({
  registerPaymentWebhookHandler: vi.fn(),
  dispatchPaymentEvent: state.dispatch,
}));
vi.mock('@/core-subscriptions/deps', () => ({
  setSubscriptionsDeps: (deps: SubscriptionsDeps) => {
    state.deps = deps;
  },
}));
vi.mock('@/core-subscriptions/lib/subscription-checkout-privacy', () => ({
  registerSubscriptionCheckoutPrivacy: state.privacy,
}));
vi.mock('@/core-subscriptions/lib/feature-gate', () => ({
  requireFeature: vi.fn(),
}));
vi.mock('@/core-subscriptions/lib/reverse-trial', () => ({
  grantReverseTrialOnSignup: vi.fn(),
}));
vi.mock('@/core-subscriptions/lib/token-grants', () => ({
  grantSignupBonusTokens: vi.fn(),
}));
vi.mock('@/server/lib/resolve-org', () => ({ resolveOrgId: vi.fn() }));
vi.mock('@/server/lib/notifications', () => ({ sendOrgNotification: vi.fn() }));
vi.mock('@/core/lib/email', () => ({ enqueueTemplateEmail: vi.fn() }));
vi.mock('@/core/lib/module/module-hooks', () => ({ registerHook: vi.fn() }));
it('an installed billing template actually wires enabled provider authorization and checkout privacy', async () => {
  await import('../_templates/config/deps/subscriptions-deps');
  const deps = state.deps;
  if (!deps) throw new Error('Installer did not configure billing');
  expect(deps.isBillingEnabled?.()).toBe(true);
  expect(deps.getEnabledProviders?.()).toEqual([]);
  await deps.getProvider?.('synthetic');
  expect(state.provider).toHaveBeenCalledExactlyOnceWith('synthetic');
  expect(state.privacy).toHaveBeenCalledTimes(1);
  const params = {
    event: { type: 'subscription.updated' as const },
    providerId: 'synthetic',
    eventId: 'synthetic-recovery',
  };
  await deps.dispatchPaymentEvent?.(params);
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(params);
});
