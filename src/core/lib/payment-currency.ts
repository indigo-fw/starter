import { TRPCError } from '@trpc/server';

/** These checkout amounts use two-decimal minor units; omitted currency preserves USD compatibility. */
export function paymentCurrency(value: string | undefined): string {
  const currency = value ?? 'usd';
  if (!/^[a-zA-Z]{3}$/.test(currency))
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid payment currency',
    });
  if (
    new Intl.NumberFormat('en', {
      style: 'currency',
      currency,
    }).resolvedOptions().maximumFractionDigits !== 2
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Checkout requires a currency with two decimal minor units',
    });
  return currency.toLowerCase();
}

/** A caller cannot reinterpret a server-configured price in a different currency. */
export function checkoutCurrency(
  configured: string | undefined,
  requested?: string
): string {
  const currency = paymentCurrency(configured);
  if (requested !== undefined && paymentCurrency(requested) !== currency)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Checkout currency differs from configured price',
    });
  return currency;
}
