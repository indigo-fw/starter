'use client';

import type { ReactNode } from 'react';

import {
  validCheckoutCurrency,
  validCheckoutQuantity,
  validPack,
} from '@/core-subscriptions/lib/checkout-offers';
import type { TokenPackDefinition } from '@/core-subscriptions/types/billing';
import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { localizeValues } from '@/core/lib/i18n/data-translations';
import { useBlankTranslations } from '@/lib/translations';
import { cn } from '@/lib/utils';

export type TokenPackCardPack = TokenPackDefinition;

/** Keep the compact USD label. Never round a price the checkout cannot accept. */
export function formatPackPrice(priceCents: number, currency = 'USD'): string {
  if (!validCheckoutCurrency(currency) || !validCheckoutQuantity(priceCents))
    return '';
  if (currency.toUpperCase() !== 'USD')
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      currencyDisplay: 'code',
    }).format(priceCents / 100);
  return priceCents % 100 === 0
    ? `$${(priceCents / 100).toFixed(0)}`
    : `$${(priceCents / 100).toFixed(2)}`;
}

/**
 * One token pack, rendered identically on the public pricing page and the
 * account billing page. The caller supplies the action (register link or
 * buy button) via `action`. Name and description are looked up in the public
 * catalogue (mark them with dataTranslations where they are defined).
 */
export function TokenPackCard({
  pack,
  action,
}: {
  pack: TokenPackCardPack;
  action: ReactNode;
}) {
  const __ = useBlankTranslations();
  const locale = usePublicLocale();
  if (!validPack(pack)) return null;
  const values = localizeValues(pack.displayValues, locale);

  return (
    <div
      className={cn(
        'flex flex-col rounded-xl border p-6 text-center',
        pack.popular
          ? 'border-brand-500 shadow-lg'
          : 'border-(--border-primary)'
      )}
    >
      {pack.popular && (
        <span className="mb-3 self-center rounded-full bg-brand-500 px-3 py-1 text-xs text-white">
          {__('Most popular')}
        </span>
      )}
      <h2 className="text-lg font-semibold">
        {__(pack.displayName ?? pack.name, values)}
      </h2>
      <p className="mt-2 text-3xl font-bold wrap-anywhere">
        {formatPackPrice(pack.priceCents, pack.currency)}
      </p>
      <p className="mt-1 text-(--text-secondary)">
        {__._n('%d token', '%d tokens', pack.tokens)}
      </p>
      {pack.description && (
        <p className="mt-2 text-sm text-(--text-secondary)">
          {__(pack.description, values)}
        </p>
      )}
      <div className="mt-6 flex flex-col">{action}</div>
    </div>
  );
}
