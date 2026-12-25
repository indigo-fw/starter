'use client';

import { type FormEvent, useState } from 'react';

import type { PaymentProviderConfig } from '@/core-payments/types/payment';
import {
  validCheckoutCurrency,
  validCheckoutQuantity as validPrice,
} from '@/core-subscriptions/lib/checkout-offers';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';
import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { localizeValues } from '@/core/lib/i18n/data-translations';
import { useBlankTranslations } from '@/core/lib/i18n/translations';

type Interval = 'monthly' | 'quarterly' | 'yearly';
export interface SubscriptionCheckoutInput {
  planId: string;
  providerId: string;
  interval: Interval;
  quote: { priceCents: number; currency: string; recurring: boolean };
}
export interface SubscriptionCheckoutProps {
  plans: readonly Omit<PlanDefinition, 'providerPrices'>[];
  providers: readonly PaymentProviderConfig[];
  initialSelection?: Pick<SubscriptionCheckoutInput, 'planId' | 'interval'>;
  pending: boolean;
  error?: string;
  onCheckout: (input: SubscriptionCheckoutInput) => void;
}

type Plan = SubscriptionCheckoutProps['plans'][number];
function pricesFor(plan: Plan | undefined) {
  return {
    monthly: plan?.priceMonthly,
    quarterly: plan?.priceQuarterly,
    yearly: plan?.priceYearly,
  };
}
function availablePeriods(
  plan: Plan | undefined,
  provider: PaymentProviderConfig | undefined
) {
  const prices = pricesFor(plan);
  return (['monthly', 'quarterly', 'yearly'] as const).filter(
    (period) =>
      provider &&
      validPrice(prices[period]) &&
      (!provider.allowedIntervals || provider.allowedIntervals.includes(period))
  );
}
function selection(
  plan: Plan | undefined,
  provider: PaymentProviderConfig | undefined,
  period?: Interval,
  strict = false
) {
  const periods = availablePeriods(plan, provider);
  const interval =
    periods.find((p) => p === period) ?? (strict ? undefined : periods[0]);
  return {
    planId: plan?.id,
    providerId: provider?.id,
    interval,
    price: interval ? pricesFor(plan)[interval] : undefined,
    currency: (plan?.currency ?? 'usd').toLowerCase(),
    recurring: provider?.supportsRecurring === true,
  };
}

/** Selection never submits: the protected server procedure resolves ownership and current pricing. */
export function SubscriptionCheckout({
  plans,
  providers,
  initialSelection,
  pending,
  error,
  onCheckout,
}: SubscriptionCheckoutProps) {
  const __ = useBlankTranslations();
  const locale = usePublicLocale();
  const choices = plans.filter(
    (plan) =>
      validCheckoutCurrency(plan.currency) &&
      Object.values(pricesFor(plan)).some(validPrice)
  );
  const methods = providers.filter((provider) => provider.enabled);
  // Resolve defaults only on entry or a deliberate customer change. A background
  // catalogue refresh must never substitute another quote or switch renewal mode.
  const [chosen, choose] = useState(() =>
    selection(
      initialSelection
        ? choices.find((p) => p.id === initialSelection.planId)
        : choices[0],
      methods[0],
      initialSelection?.interval ?? 'monthly',
      !!initialSelection
    )
  );
  const plan = choices.find((p) => p.id === chosen.planId);
  const provider = methods.find((p) => p.id === chosen.providerId);
  const prices = pricesFor(plan);
  const intervals = availablePeriods(plan, provider);
  const current = selection(plan, provider, chosen.interval, true);
  const selectedInterval =
    current.price === chosen.price &&
    current.currency === chosen.currency &&
    current.recurring === chosen.recurring
      ? current.interval
      : undefined;
  const changed = !!chosen.interval && !selectedInterval;
  const labels = {
    monthly: __('Monthly'),
    quarterly: __('Quarterly'),
    yearly: __('Yearly'),
  };
  const disabled = pending || !plan || !provider || !selectedInterval;
  const selectClass =
    'w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-brand-500';
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !plan || !provider || !selectedInterval) return;
    const priceCents = prices[selectedInterval];
    if (!validPrice(priceCents)) return;
    onCheckout({
      quote: {
        priceCents,
        currency: (plan.currency ?? 'usd').toLowerCase(),
        recurring: provider.supportsRecurring === true,
      },
      planId: plan.id,
      providerId: provider.id,
      interval: selectedInterval,
    });
  }
  return (
    <form
      onSubmit={submit}
      aria-label={__('Subscription checkout')}
      className="mb-6 space-y-4 rounded-lg border border-(--border-primary) p-6"
    >
      <h2 className="font-semibold">{__('Choose a membership')}</h2>
      {!methods.length && (
        <p role="status">{__('Payments are currently unavailable.')}</p>
      )}
      <label className="block text-sm font-medium">
        {__('Membership')}
        <select
          value={plan?.id ?? ''}
          disabled={pending || !choices.length}
          onChange={(event) =>
            choose(
              selection(
                choices.find((p) => p.id === event.target.value),
                provider,
                chosen.interval,
                !!initialSelection
              )
            )
          }
          className={selectClass}
        >
          {!plan && (
            <option value="" disabled>
              {__('Choose a membership')}
            </option>
          )}
          {choices.map((value) => (
            <option key={value.id} value={value.id}>
              {__(
                value.displayName ?? value.name,
                localizeValues(value.displayValues, locale)
              )}
            </option>
          ))}
        </select>
      </label>
      <label className="block text-sm font-medium">
        {__('Payment method')}
        <select
          value={provider?.id ?? ''}
          disabled={pending || !methods.length}
          onChange={(event) =>
            choose(
              selection(
                plan,
                methods.find((p) => p.id === event.target.value),
                chosen.interval,
                !!initialSelection && !!chosen.interval
              )
            )
          }
          className={selectClass}
        >
          {!provider && (
            <option value="" disabled>
              {__('Payment method')}
            </option>
          )}
          {methods.map((value) => (
            <option key={value.id} value={value.id}>
              {value.name}
            </option>
          ))}
        </select>
      </label>
      <label className="block text-sm font-medium">
        {__('Billing period')}
        <select
          value={selectedInterval ?? ''}
          disabled={pending || !intervals.length}
          onChange={(event) => {
            const next = intervals.find(
              (value) => value === event.target.value
            );
            if (next) choose(selection(plan, provider, next, true));
          }}
          className={selectClass}
        >
          {!selectedInterval && (
            <option value="" disabled>
              {__('Choose a billing period')}
            </option>
          )}
          {intervals.map((value) => (
            <option key={value} value={value}>
              {labels[value]} -{' '}
              {new Intl.NumberFormat(locale, {
                style: 'currency',
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
                currency: plan?.currency ?? 'usd',
              }).format((prices[value] ?? 0) / 100)}
            </option>
          ))}
        </select>
      </label>
      {changed && (
        <p role="alert">
          {__('This offer is unavailable. Review the current billing options.')}
        </p>
      )}
      {!!provider && !!plan && !intervals.length && (
        <p role="status">
          {__(
            'This payment method has no available billing period for this membership.'
          )}
        </p>
      )}
      {provider && selectedInterval && (
        <p className="text-sm text-(--text-secondary)">
          {provider.supportsRecurring === true
            ? __(
                'This membership renews automatically on the selected billing schedule.'
              )
            : __('This is a one-time payment with no automatic renewal.')}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger-500">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={disabled}
        className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 focus-visible:outline-2 focus-visible:outline-brand-500 disabled:opacity-50"
      >
        {pending ? __('Opening checkout...') : __('Continue to checkout')}
      </button>
    </form>
  );
}
