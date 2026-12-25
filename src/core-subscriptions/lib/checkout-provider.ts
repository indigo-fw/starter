import { TRPCError } from '@trpc/server';

import type {
  BillingInterval,
  PaymentProvider,
  PaymentProviderConfig,
  PreparedSubscriptionCheckout,
  SubscriptionCheckoutTerms,
} from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';

type CheckoutAction = 'checkout' | 'pack' | 'portal';

export function configuredProvider(
  id: string,
  action: CheckoutAction,
  interval?: BillingInterval
): PaymentProviderConfig {
  const deps = getSubscriptionsDeps();
  const matches = (deps.getEnabledProviders?.() ?? []).filter(
    (config) => config.id === id && config.enabled
  );
  const config = matches[0];
  if (!deps.isBillingEnabled?.() || matches.length !== 1 || !config)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The selected payment provider is disabled or unavailable',
    });
  if (
    (action === 'pack' && !config.supportsOneTimePayments) ||
    (action === 'portal' && !config.supportsCustomerPortal)
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'The selected payment provider does not support this billing action',
    });
  if (
    interval &&
    config.allowedIntervals &&
    !config.allowedIntervals.includes(interval)
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'This billing interval is not supported by the provider',
    });
  return config;
}

/** Charge-capable actions require current configuration, not just a registered or cached SDK. */
export async function getCheckoutProvider(
  id: string,
  action: CheckoutAction,
  interval?: BillingInterval
) {
  configuredProvider(id, action, interval);
  const provider = await getSubscriptionsDeps().getProvider?.(id);
  if (!provider || provider.config.id !== id)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Payment provider "' + id + '" is not available',
    });
  // Initialization can await I/O while operator configuration changes.
  configuredProvider(id, action, interval);
  if (!provider.config.enabled)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The selected payment provider is disabled or unavailable',
    });
  return provider;
}

export async function prepareMembershipCheckout(
  provider: PaymentProvider,
  terms: SubscriptionCheckoutTerms
): Promise<PreparedSubscriptionCheckout> {
  if (!provider.prepareSubscriptionCheckout)
    return (params) => provider.createCheckout({ ...params, ...terms });

  const create = await provider.prepareSubscriptionCheckout(terms);
  configuredProvider(provider.config.id, 'checkout', terms.interval);
  if (!provider.config.enabled)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The selected payment provider is disabled or unavailable',
    });
  return create;
}

/** A local synthetic merchant can use HTTP, never an external checkout. */
export function hostedDestination(value: string | null): string | null {
  if (
    !value ||
    value.length > 4096 ||
    /[\u0000-\u0020\u007f\\]/.test(value) ||
    !/^https?:\/\/[^/]/i.test(value) ||
    !URL.canParse(value)
  )
    return null;
  const url = new URL(value);
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return value;
  return process.env.NODE_ENV !== 'production' &&
    url.protocol === 'http:' &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    ? value
    : null;
}
