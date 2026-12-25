import type { PaymentProviderConfig } from '@/core-payments/types/payment';

export const PAYMENT_PROVIDERS: PaymentProviderConfig[] = [
  {
    id: 'stripe',
    name: 'Stripe',
    description: 'Credit card payments via Stripe',
    supportsRecurring: true,
    supportsOneTimePayments: true,
    supportsCustomerPortal: true,
    supportsStoredPaymentMethods:
      process.env.STRIPE_SHOW_SAVED_CARDS === 'true',
    enabled: !!process.env.STRIPE_SECRET_KEY,
    allowedIntervals: ['monthly', 'quarterly', 'yearly'],
  },
  {
    id: 'nowpayments',
    name: 'NOWPayments',
    description: 'Cryptocurrency payments via NOWPayments',
    supportsRecurring: false,
    enabled: Boolean(
      process.env.NOWPAYMENTS_API_KEY?.trim() &&
      process.env.NOWPAYMENTS_IPN_SECRET?.trim()
    ),
    allowedIntervals: ['yearly'],
  },
];

export function getProviderConfig(
  id: string
): PaymentProviderConfig | undefined {
  return PAYMENT_PROVIDERS.find((p) => p.id === id);
}

export function getEnabledProviderConfigs(): PaymentProviderConfig[] {
  return PAYMENT_PROVIDERS.filter((p) => p.enabled);
}
