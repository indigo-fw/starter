'use client';
import { useState } from 'react';

import { TokenPackCard } from '@/components/public/TokenPackCard';
import { checkoutPacks } from '@/core-subscriptions/lib/checkout-offers';
import type { TokenPackDefinition } from '@/core-subscriptions/types/billing';
import { useBlankTranslations } from '@/core/lib/i18n/translations';

interface Props {
  account: string;
  packs: readonly TokenPackDefinition[];
  methods: readonly { id: string; name: string }[];
  canManage: boolean;
  busy: boolean;
  failed: boolean;
  onPurchase: (input: {
    packId: string;
    providerId: string;
    quote: {
      account: string;
      currency: string;
      priceCents: number;
      tokens: number;
    };
  }) => void;
}

export function TokenPackCheckout({
  account,
  packs,
  methods,
  canManage,
  busy,
  failed,
  onPurchase,
}: Props) {
  const __ = useBlankTranslations();
  const tokenPacks = checkoutPacks(packs);
  const packMethods = account && canManage ? methods : [];
  // Reordering alone is harmless. Require a deliberate choice after changes to terms.
  const terms = JSON.stringify(
    tokenPacks
      .map((pack) =>
        JSON.stringify([
          pack.id,
          pack.priceCents,
          (pack.currency ?? 'usd').toLowerCase(),
          pack.tokens,
        ])
      )
      .sort()
  );
  const [choice, choose] = useState(() => ({
    id: packMethods[0]?.id ?? '',
    terms,
  }));
  const selectedPackMethod =
    choice.terms === terms
      ? packMethods.find((provider) => provider.id === choice.id)
      : undefined;
  if (!tokenPacks.length) return null;
  return (
    <div className="mb-6">
      <h2 className="mb-3 font-semibold">{__('Buy Tokens')}</h2>
      {packMethods.length > 0 && (
        <label className="mb-4 block text-sm font-medium">
          {__('Token payment method')}
          <select
            required
            value={selectedPackMethod?.id ?? ''}
            disabled={busy}
            onChange={(event) => choose({ id: event.target.value, terms })}
            className="mt-1 block w-full min-w-0 rounded-lg border border-(--border-primary) bg-(--surface-primary) p-2 focus-visible:outline-2 focus-visible:outline-brand-500"
          >
            {!selectedPackMethod && (
              <option disabled value="">
                {__('Token payment method')}
              </option>
            )}
            {packMethods.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {canManage && !packMethods.length && (
        <p role="status" className="mb-3">
          {__('Token purchases are currently unavailable.')}
        </p>
      )}
      {failed && (
        <p role="alert" className="mb-3 text-danger-500">
          {__(
            'Checkout unavailable. Check your payment status before retrying.'
          )}
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-3">
        {tokenPacks.map((pack) => (
          <TokenPackCard
            key={pack.id}
            pack={pack}
            action={
              <button
                disabled={busy || !selectedPackMethod}
                onClick={() => {
                  if (account && selectedPackMethod && !busy)
                    onPurchase({
                      quote: {
                        account,
                        currency: (pack.currency ?? 'usd').toLowerCase(),
                        priceCents: pack.priceCents,
                        tokens: pack.tokens,
                      },
                      packId: pack.id,
                      providerId: selectedPackMethod.id,
                    });
                }}
                className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600 focus-visible:outline-2 focus-visible:outline-brand-500 disabled:opacity-50"
              >
                {__('Buy now')}
              </button>
            }
          />
        ))}
      </div>
    </div>
  );
}
