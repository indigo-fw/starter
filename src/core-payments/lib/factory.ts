import { TRPCError } from '@trpc/server';

import { getPaymentsDeps } from '@/core-payments/deps';
import type {
  PaymentProvider,
  PaymentProviderConfig,
} from '@/core-payments/types/payment';
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';

type ProviderFactory = () => Promise<PaymentProvider | null>;
interface ProviderRegistration {
  factory: ProviderFactory;
  registrationId?: string;
  provider?: PaymentProvider;
  pending?: Promise<PaymentProvider | null>;
}
// Startup, tRPC and webhook bundles must resolve the same extension registration.
const runtime = globalThis as typeof globalThis & {
  __indigoPaymentProviders?: Map<string, ProviderRegistration>;
};
const registrations = (runtime.__indigoPaymentProviders ??= new Map<
  string,
  ProviderRegistration
>());
registerMemoryStat('paymentProviders', () => registrations.size);

/** Replace invalidates the cached client. A named registration is idempotent across bundles. */
export function registerPaymentProvider(
  id: string,
  factory: ProviderFactory,
  registrationId?: string
): void {
  if (
    !/^[a-z][a-z0-9-]{0,49}$/.test(id) ||
    typeof factory !== 'function' ||
    (registrationId !== undefined &&
      !/^[a-z][a-z0-9.-]{0,99}$/.test(registrationId))
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid payment provider registration',
    });
  if (
    registrationId &&
    registrations.get(id)?.registrationId === registrationId
  )
    return;
  if (!registrations.has(id) && registrations.size >= 64)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Too many payment provider registrations',
    });
  registrations.set(id, { factory, registrationId });
}

/** Explicit eviction for removed adapters and isolated tests; no customer-supplied mutation path. */
export function unregisterPaymentProvider(id: string): void {
  registrations.delete(id);
}

/** Single-flight initialization. Replaced in-flight clients must never escape into a payment. */
export async function getProvider(id: string): Promise<PaymentProvider | null> {
  const entry = registrations.get(id);
  if (!entry) return null;
  if (entry.provider) return entry.provider;
  if (entry.pending) return entry.pending;
  const pending: Promise<PaymentProvider | null> = Promise.resolve()
    .then(entry.factory)
    .then((provider) => {
      if (registrations.get(id) !== entry)
        throw new TRPCError({
          code: 'CONFLICT',
          message:
            'Payment provider changed during initialization; retry the request',
        });
      if (provider) entry.provider = provider;
      return provider;
    })
    .finally(() => {
      if (entry.pending === pending) entry.pending = undefined;
    });
  entry.pending = pending;
  return pending;
}

export async function getDefaultProvider(): Promise<PaymentProvider | null> {
  const first = getPaymentsDeps().getEnabledProviderConfigs()[0];
  return first ? getProvider(first.id) : null;
}
export function getEnabledProviders(): PaymentProviderConfig[] {
  return getPaymentsDeps().getEnabledProviderConfigs();
}
export function isBillingEnabled(): boolean {
  return getEnabledProviders().length > 0;
}

// A later bundle loading built-ins must not overwrite an application extension.
if (!registrations.has('stripe'))
  registerPaymentProvider(
    'stripe',
    async () => {
      if (!process.env.STRIPE_SECRET_KEY) return null;
      const { StripeProvider } =
        await import('@/core-payments/providers/stripe-provider');
      return new StripeProvider();
    },
    'indigo.builtin.stripe'
  );
if (!registrations.has('inovio'))
  registerPaymentProvider(
    'inovio',
    async () => {
      const { inovioConfigured } =
        await import('@/core-payments/lib/inovio/config');
      if (!inovioConfigured()) return null;
      const { InovioProvider } =
        await import('@/core-payments/providers/inovio-provider');
      return new InovioProvider();
    },
    'indigo.builtin.inovio'
  );
// NOWPayments registers through core-payments-crypto when installed.
