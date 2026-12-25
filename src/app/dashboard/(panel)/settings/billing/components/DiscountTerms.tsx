'use client';
import { DiscountType } from '@/core-payments/types/payment';
import type { DiscountSummary } from '@/core-subscriptions/lib/discount-administration';
import { useAdminTranslations } from '@/lib/translations';

export function DiscountTerms({ summary }: { summary: DiscountSummary }) {
  const __ = useAdminTranslations();
  if (!summary?.length) return <>{__('Amount unavailable')}</>;
  return (
    <ul className="space-y-1 whitespace-normal">
      {summary.map(({ plan, interval, rule, currency }, i) => {
        const period =
          interval === 'monthly'
            ? __('Monthly')
            : interval === 'quarterly'
              ? __('Quarterly')
              : interval === 'yearly'
                ? __('Yearly')
                : null;
        const money = (cents: number) =>
          currency
            ? currency.toUpperCase() + ' ' + (cents / 100).toFixed(2)
            : plan
              ? __('Amount unavailable')
              : (cents / 100).toFixed(2) + ' ' + __('in plan currency');
        const label =
          rule.type === DiscountType.PERCENTAGE
            ? rule.value + '%'
            : rule.type === DiscountType.FIXED_PRICE
              ? money(rule.value)
              : rule.trialDays +
                ' ' +
                __('days') +
                (rule.type === DiscountType.TRIAL
                  ? ' / ' + money(rule.trialPriceCents)
                  : ' / ' + __('Free Trial'));
        return (
          <li key={i} className="tabular-nums">
            {[
              plan ?? (summary.length > 1 ? __('All other plans') : null),
              period,
              label,
            ]
              .filter(Boolean)
              .join(' · ')}
          </li>
        );
      })}
    </ul>
  );
}
