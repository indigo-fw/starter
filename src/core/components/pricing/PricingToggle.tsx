'use client';
import { useState } from 'react';

import './pricing.css';

import type { PricingPlan } from '@/core/config/pricing';
import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { localizeValues } from '@/core/lib/i18n/data-translations';
import { useBlankTranslations } from '@/core/lib/i18n/translations';
import { cn } from '@/lib/utils';

type Interval = 'monthly' | 'quarterly' | 'yearly';
interface PricingToggleProps {
  plans: PricingPlan[];
  cryptoEnabled?: boolean;
  registerHref: string;
  intervalLabels?: Partial<Record<Interval, string>>;
}
/**
 * Plan text (name, description, features, call to action) is looked up in
 * the public catalogue at render time, so a plan catalogue that marks its
 * strings with dataTranslations renders translated; unmarked text falls back
 * to the configured English. `plan.values` fills placeholders in that text.
 */
export function PricingToggle({
  plans,
  cryptoEnabled = false,
  registerHref,
  intervalLabels = {},
}: PricingToggleProps) {
  const __ = useBlankTranslations();
  const locale = usePublicLocale();
  const labels: Record<Interval, string> = {
    monthly: __('Monthly'),
    quarterly: __('Quarterly'),
    yearly: __('Yearly'),
  };
  const periods: Record<Interval, string> = {
    monthly: __('month'),
    quarterly: __('quarter'),
    yearly: __('year'),
  };
  const [interval, setInterval] = useState<Interval>('monthly');
  const intervals: Interval[] = plans.some(
    (plan) => plan.priceQuarterly !== undefined
  )
    ? ['monthly', 'quarterly', 'yearly']
    : ['monthly', 'yearly'];
  return (
    <div>
      <div
        role="group"
        aria-label={__('Billing period')}
        className="mb-10 flex flex-wrap items-center justify-center gap-3"
      >
        {intervals.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={interval === value}
            onClick={() => setInterval(value)}
            className={cn(
              'rounded-lg border px-4 py-2 text-sm font-medium',
              interval === value
                ? 'border-brand-500 bg-brand-500 text-white'
                : 'border-(--border-primary)'
            )}
          >
            {intervalLabels[value] ?? labels[value]}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
        {plans
          .filter(
            (plan) =>
              interval !== 'quarterly' ||
              plan.id === 'free' ||
              plan.priceQuarterly !== undefined
          )
          .map((plan) => {
            const free = plan.id === 'free';
            const values = localizeValues(plan.values, locale);
            const price = free
              ? plan.priceMonthly
              : interval === 'yearly'
                ? plan.priceYearly
                : interval === 'quarterly'
                  ? plan.priceQuarterly
                  : plan.priceMonthly;
            return (
              <div
                key={plan.id}
                className={cn(
                  'pricing-card flex flex-col rounded-xl border p-6',
                  plan.popular
                    ? 'pricing-card-highlighted relative border-brand-500 shadow-lg'
                    : 'border-(--border-primary)'
                )}
              >
                {plan.popular && (
                  <span className="mb-2 text-xs text-brand-500">
                    {__('Most Popular')}
                  </span>
                )}
                <h3 className="text-lg font-semibold">
                  {__(plan.name, values)}
                </h3>
                <p className="mt-1 text-sm text-(--text-secondary)">
                  {__(plan.description, values)}
                </p>
                <div className="mt-4 mb-6">
                  <span className="text-3xl font-bold">{price}</span>
                  {!free && (
                    <span className="text-sm text-(--text-secondary)">
                      /{intervalLabels[interval] ?? periods[interval]}
                    </span>
                  )}
                </div>
                <ul className="mb-8 flex-1 space-y-2">
                  {plan.features.map((feature) => (
                    <li key={feature} className="text-sm">
                      {__(feature, values)}
                    </li>
                  ))}
                </ul>
                <a
                  href={
                    free
                      ? registerHref
                      : `${registerHref}?plan=${encodeURIComponent(plan.id)}&interval=${interval}`
                  }
                  className={cn(
                    'block rounded-lg px-4 py-2.5 text-center text-sm font-medium transition-colors',
                    plan.popular
                      ? 'bg-brand-500 text-white hover:bg-brand-600'
                      : 'border border-(--border-primary) hover:bg-(--surface-secondary)'
                  )}
                >
                  {__(plan.cta, values)}
                </a>
                {cryptoEnabled && interval === 'yearly' && !free && (
                  <p className="mt-2 text-center text-xs text-(--text-muted)">
                    {__('Pay with Crypto')}
                  </p>
                )}
              </div>
            );
          })}
      </div>
    </div>
  );
}
