/**
 * core-payments-crypto module registration entrypoint.
 *
 * Registers the NOWPayments crypto payment provider with the core-billing factory.
 * Import this as a side-effect in server.ts to enable crypto payments.
 */
import { registerPaymentProvider } from '@/core-payments/lib/factory';
import { nowPaymentsConfigured } from '@/core-payments/lib/payment-mode';

registerPaymentProvider('nowpayments', async () => {
  if (!nowPaymentsConfigured()) return null;
  const { NowPaymentsProvider } =
    await import('@/core-payments-crypto/providers/nowpayments-provider');
  return new NowPaymentsProvider();
});

// Re-export provider for direct use
export { NowPaymentsProvider } from './providers/nowpayments-provider';
