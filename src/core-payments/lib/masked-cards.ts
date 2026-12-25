import { TRPCError } from '@trpc/server';
import { z } from 'zod';

const names = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  discover: 'Discover',
  diners: 'Diners Club',
  jcb: 'JCB',
  unionpay: 'UnionPay',
  cartes_bancaires: 'Cartes Bancaires',
  eftpos_au: 'eftpos',
} as const;
export function cardBrand(brand: string | undefined) {
  return brand && Object.hasOwn(names, brand)
    ? names[brand as keyof typeof names]
    : null;
}
const card = z.strictObject({
  last4: z.string().regex(/^[0-9]{4}$/),
  brand: z.enum(Object.values(names)).nullable(),
  expiryMonth: z.number().int().min(1).max(12),
  expiryYear: z.number().int().min(2000).max(9999),
  invoiceDefault: z.boolean(),
});
const listing = z
  .strictObject({ cards: z.array(card).max(20), hasMore: z.boolean() })
  .refine(
    (value) => value.cards.filter((item) => item.invoiceDefault).length <= 1
  );
export type MaskedCards = z.infer<typeof listing>;
export function maskedCards(value: unknown): MaskedCards {
  const result = listing.safeParse(value);
  if (!result.success)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Saved cards unavailable',
    });
  return result.data;
}
