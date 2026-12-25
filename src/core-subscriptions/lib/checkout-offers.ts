import type { TokenPackDefinition } from '@/core-subscriptions/types/billing';

/** Same two-decimal contract as paymentCurrency, usable without a server import. */
export function validCheckoutCurrency(
  value: string | undefined = 'usd'
): boolean {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z]{3}$/.test(value) &&
    new Intl.NumberFormat('en', {
      style: 'currency',
      currency: value,
    }).resolvedOptions().maximumFractionDigits === 2
  );
}
export function validCheckoutQuantity(
  value: number | undefined
): value is number {
  return (
    value !== undefined &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647
  );
}
export function validPack(pack: TokenPackDefinition): boolean {
  return (
    typeof pack.id === 'string' &&
    pack.id.trim().length > 0 &&
    pack.id.length <= 50 &&
    validCheckoutQuantity(pack.priceCents) &&
    validCheckoutQuantity(pack.tokens) &&
    validCheckoutCurrency(pack.currency)
  );
}
export function checkoutPacks(packs: readonly TokenPackDefinition[]) {
  const counts = new Map<string, number>();
  for (const pack of packs) counts.set(pack.id, (counts.get(pack.id) ?? 0) + 1);
  return packs.filter((pack) => counts.get(pack.id) === 1 && validPack(pack));
}
