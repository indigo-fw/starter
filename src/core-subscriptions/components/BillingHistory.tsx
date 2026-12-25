'use client';
import { useState } from 'react';

import { MembershipHistory } from './MembershipHistory';

import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

interface BillingHistoryProps {
  account: string;
  membership?: boolean;
}
export function BillingHistory(props: BillingHistoryProps) {
  return <AccountHistory key={props.account} {...props} />;
}
function AccountHistory({ account, membership = false }: BillingHistoryProps) {
  const __ = useBlankTranslations();
  const [open, setOpen] = useState(false);
  return (
    <section className="mt-5 border-t border-(--border-primary) pt-4">
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? __('Hide checkout history') : __('Show checkout history')}
      </button>
      {membership && <MembershipHistory account={account} />}
      {open && <Checkouts account={account} />}
    </section>
  );
}

function Checkouts({ account }: { account: string }) {
  const __ = useBlankTranslations(),
    locale = usePublicLocale();
  const [pages, setPages] = useState<string[]>([]),
    before = pages.at(-1);
  const result = trpc.billing.getCheckoutHistory.useQuery(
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
  const statusLabels: Record<string, string> = {
    completed: __('Checkout completed'),
    activated: __('Activated'),
    failed: __('Payment failed'),
    refunded: __('Refund recorded'),
    review: __('Under review'),
    pending: __('Awaiting confirmation'),
  };
  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{__('Checkout history')}</h3>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={result.isFetching}
          onClick={() => void result.refetch()}
        >
          {__('Refresh')}
        </button>
      </div>
      <p className="text-sm text-(--text-secondary)">
        {__(
          'Only checkouts started here appear. Renewals and earlier payments may be missing. Amounts show the original receipt.'
        )}
      </p>
      {result.isError ? (
        <p role="alert">
          {__('Checkout history is unavailable. Try again or contact support.')}
        </p>
      ) : !page ? (
        <p role="status">{__('Loading...')}</p>
      ) : !page.items.length ? (
        <p>{__('No checkouts here yet.')}</p>
      ) : (
        <ul className="divide-y divide-(--border-primary)">
          {page.items.map((row) => {
            const date = new Date(row.createdAt);
            const title =
              row.kind === 'token_pack'
                ? __('Token pack')
                : row.interval === 'monthly'
                  ? __('Monthly membership')
                  : row.interval === 'quarterly'
                    ? __('Quarterly membership')
                    : row.interval === 'yearly'
                      ? __('Yearly membership')
                      : __('Membership');
            return (
              <li
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-2 py-3"
              >
                <div>
                  <p>{title}</p>
                  <time
                    className="text-sm text-(--text-secondary)"
                    dateTime={date.toISOString()}
                  >
                    {date.toLocaleString(locale, {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    })}
                  </time>
                </div>
                <div className="text-end">
                  <p>{statusLabels[row.status] ?? __('Under review')}</p>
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
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        {before && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setPages((old) => old.slice(0, -1))}
          >
            {__('Newer checkouts')}
          </button>
        )}
        {next && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={result.isFetching}
            onClick={() => setPages((old) => [...old, next])}
          >
            {__('Older checkouts')}
          </button>
        )}
      </div>
    </div>
  );
}
