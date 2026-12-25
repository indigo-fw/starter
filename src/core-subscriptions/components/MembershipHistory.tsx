'use client';
import { useState } from 'react';

import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export function MembershipHistory({ account }: { account: string }) {
  return <MembershipActivity key={account} account={account} />;
}
function MembershipActivity({ account }: { account: string }) {
  const __ = useBlankTranslations();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-3">
      <button
        className="btn btn-secondary btn-sm"
        aria-expanded={open}
        type="button"
        onClick={() => setOpen(!open)}
      >
        {open ? __('Hide membership activity') : __('Show membership activity')}
      </button>
      {open && <Activity account={account} />}
    </div>
  );
}
function Activity({ account }: { account: string }) {
  const __ = useBlankTranslations(),
    locale = usePublicLocale();
  const [pages, setPages] = useState<string[]>([]),
    before = pages.at(-1);
  const result = trpc.billing.getMembershipHistory.useQuery(
    { account, before },
    {
      staleTime: 0,
      retry: false,
      refetchOnWindowFocus: true,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
    }
  );
  const page =
    result.isFetchedAfterMount && !result.isError ? result.data : undefined;
  const next = page?.next;
  const labels = {
    cancel: __('Automatic renewal turned off'),
    resume: __('Automatic renewal resumed'),
    change: __('Billing interval selected'),
    bonus: __('Retention bonus selected'),
    discount: __('Renewal discount selected'),
    settled: __('Renewal completed'),
  };
  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{__('Membership activity')}</h3>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void result.refetch()}
          disabled={result.isFetching}
        >
          {__('Refresh')}
        </button>
      </div>
      {result.isError ? (
        <p role="alert">{__('Unable to verify membership activity.')}</p>
      ) : !page ? (
        <p role="status">{__('Loading...')}</p>
      ) : !page.items.length ? (
        <p>{__('No membership changes yet.')}</p>
      ) : (
        <ul className="divide-y divide-(--border-primary)">
          {page.items.map((row) => (
            <li
              key={row.id}
              className="flex flex-wrap items-center justify-between gap-2 py-3"
            >
              <div>
                <p>{labels[row.action]}</p>
                <time
                  className="text-sm text-(--text-secondary)"
                  dateTime={row.createdAt}
                >
                  {new Date(row.createdAt).toLocaleString(locale, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  })}
                </time>
                {row.failedAttempts > 0 && (
                  <p>
                    {__('Failed renewal attempts')} · {row.failedAttempts}
                  </p>
                )}
              </div>
              <div className="text-end">
                {row.action !== 'cancel' && (
                  <p>
                    {row.interval === 'monthly'
                      ? __('Monthly')
                      : row.interval === 'quarterly'
                        ? __('Quarterly')
                        : __('Yearly')}
                  </p>
                )}
                {row.receipt && (
                  <p className="font-semibold tabular-nums">
                    {(row.receipt.amountCents / 100).toLocaleString(locale, {
                      style: 'currency',
                      currency: row.receipt.currency,
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}
                  </p>
                )}
                <p className="text-sm">
                  {__('Term end')} ·{' '}
                  <time dateTime={row.periodEnd}>
                    {new Date(row.periodEnd).toLocaleDateString(locale)}
                  </time>
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        {before && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setPages((old) => old.slice(0, -1))}
          >
            {__('Newer changes')}
          </button>
        )}
        {next && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={result.isFetching}
            onClick={() => setPages((old) => [...old, next])}
          >
            {__('Older changes')}
          </button>
        )}
      </div>
    </div>
  );
}
