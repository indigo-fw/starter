'use client';

import type { ExternalMembershipAccess } from '../types/finite-access';

import { useBlankTranslations } from '@/lib/translations';

/** Plan status of a membership another application still bills. */
export function ExternalMembershipStatus({
  access,
  planName,
  locale,
}: {
  access: ExternalMembershipAccess;
  planName: string;
  locale?: string;
}) {
  const __ = useBlankTranslations();
  const day = (value: string) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(new Date(value));
  const period =
    access.interval === 'monthly'
      ? __('Monthly')
      : access.interval === 'quarterly'
        ? __('Quarterly')
        : access.interval === 'yearly'
          ? __('Yearly')
          : null;
  return (
    <div data-external-membership={access.pastDue ? 'past_due' : 'active'}>
      <p className="text-xl font-bold">
        {planName}
        {period && ' · ' + period}
      </p>
      <div className="mt-1 text-sm text-(--text-secondary)">
        <p>
          {access.pastDue
            ? __(
                'The last renewal payment failed. We keep your membership open while the payment is retried.'
              )
            : access.trial
              ? __('Status: {status}', { status: __('Trial') })
              : __('Status: {status}', { status: __('Active') })}
        </p>
        <p>
          {access.renewsAt
            ? __('Renews on {date}', { date: day(access.renewsAt) })
            : __('Ends on {date} and does not renew', {
                date: day(access.paidUntil),
              })}
        </p>
      </div>
    </div>
  );
}
