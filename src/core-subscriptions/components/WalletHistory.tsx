'use client';
import { useState } from 'react';

import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export function WalletHistory({ account }: { account: string }) {
  return <AccountWalletHistory key={account} account={account} />;
}
function AccountWalletHistory({ account }: { account: string }) {
  const __ = useBlankTranslations();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-4 border-t border-(--border-primary) pt-3">
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? __('Hide token history') : __('Show token history')}
      </button>
      {open && <Entries account={account} />}
    </div>
  );
}
const pageSize = 10;
function Entries({ account }: { account: string }) {
  const __ = useBlankTranslations(),
    locale = usePublicLocale();
  const [pages, setPages] = useState<string[]>([]);
  const before = pages.at(-1);
  const result = trpc.billing.getTokenTransactions.useQuery(
    { limit: pageSize + 1, before, account },
    {
      staleTime: 0,
      refetchOnWindowFocus: true,
      retry: false,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchInterval: typeof window !== 'undefined' && !before ? 60000 : false,
    }
  );
  const labels: Record<string, string> = {
    purchase: __('Token purchase'),
    subscription_grant: __('Subscription tokens'),
    expiry: __('Expired tokens'),
    refund: __('Refund'),
    bonus: __('Bonus'),
    spent: __('Tokens spent'),
    added: __('Tokens added'),
    adjustment: __('Adjustment'),
  };
  const rows =
    result.isError || !result.isFetchedAfterMount ? undefined : result.data;
  const visible = rows?.slice(0, pageSize);
  const last = visible?.at(-1)?.id;
  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{__('Token history')}</h3>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={result.isFetching}
          onClick={() => void result.refetch()}
        >
          {__('Refresh')}
        </button>
      </div>
      {result.isError ? (
        <p role="alert">
          {__('Token history is unavailable. Try again or contact support.')}
        </p>
      ) : !rows ? (
        <p role="status">{__('Loading...')}</p>
      ) : !rows.length ? (
        <p>{__('No token activity yet.')}</p>
      ) : (
        <ul className="divide-y divide-(--border-primary)">
          {visible?.map((entry) => {
            const date = new Date(entry.createdAt);
            return (
              <li
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 py-3"
              >
                <div>
                  <p>{labels[entry.reason] ?? labels.adjustment}</p>
                  <time
                    dateTime={date.toISOString()}
                    className="text-sm text-(--text-secondary)"
                  >
                    {date.toLocaleString(locale, {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    })}
                  </time>
                </div>
                <div className="text-end tabular-nums">
                  <p className="font-semibold">
                    {entry.amount.toLocaleString(locale, {
                      signDisplay: 'exceptZero',
                    })}
                  </p>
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
            {__('Newer activity')}
          </button>
        )}
        {rows && rows.length > pageSize && last && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={result.isFetching}
            onClick={() => setPages((old) => [...old, last])}
          >
            {__('Older activity')}
          </button>
        )}
      </div>
    </div>
  );
}
