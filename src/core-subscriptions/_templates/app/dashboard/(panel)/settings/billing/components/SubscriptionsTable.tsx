'use client';

import { useEffect, useState } from 'react';

import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

interface SubscriptionsTableProps {
  from?: string;
  to?: string;
  planFilter?: string;
  statusFilter?: string;
}

const PLAN_NAMES: Record<string, string> = {
  free: 'Free',
  starter: 'Starter',
  pro: 'Pro',
  enterprise: 'Enterprise',
};

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'active':
      return 'badge badge-published';
    case 'trialing':
      return 'badge badge-scheduled';
    case 'past_due':
      return 'badge badge-scheduled';
    case 'canceled':
    case 'unpaid':
      return 'badge badge-draft';
    default:
      return 'badge';
  }
}

export function SubscriptionsTable({
  from,
  to,
  planFilter,
  statusFilter,
}: SubscriptionsTableProps) {
  const __ = useAdminTranslations();
  const [erasureReview, setErasureReview] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  // Reset page to 1 when filters change (adjust state during render — React docs pattern)
  const filterKey = `${erasureReview}|${debouncedSearch}|${planFilter}|${statusFilter}|${pageSize}|${from}|${to}`;
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey);
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey);
    if (page !== 1) setPage(1);
  }

  const { data, isLoading, isError, error } =
    trpc.billing.listSubscriptions.useQuery(
      {
        page,
        pageSize,
        status: statusFilter || undefined,
        planId: planFilter || undefined,
        from: from || undefined,
        to: to || undefined,
        search: debouncedSearch || undefined,
        erasureReview: erasureReview || undefined,
      },
      {
        retry: false,
        refetchOnWindowFocus: true,
        gcTime: typeof window === 'undefined' ? Infinity : 0,
      }
    );

  if (isError || error)
    return <p role="alert">{__('Payment review is unavailable.')}</p>;
  const results = data?.results ?? [];
  const total = data?.total ?? 0;
  const totalPages = data?.totalPages ?? 1;
  const showFrom = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const showTo = Math.min(page * pageSize, total);

  return (
    <div className="card overflow-hidden">
      <div className="widget-header">
        <h2 className="font-semibold text-(--text-primary)">
          {__('Subscription')} ·{' '}
          {erasureReview ? __('Deletion request date') : __('Created')} (UTC)
        </h2>
      </div>

      <label className="flex items-center gap-2 px-4 pt-3 text-sm">
        <input
          type="checkbox"
          checked={erasureReview}
          onChange={(event) => setErasureReview(event.target.checked)}
        />
        <span>{__('Review billing after account deletion')}</span>
      </label>
      {/* Search + page size */}
      <div className="flex flex-wrap items-center gap-3 border-b border-(--border-primary) p-4">
        <input
          type="text"
          className="search-input max-w-80"
          aria-label={__('Search organizations...')}
          maxLength={200}
          placeholder={__('Search organizations...')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="flex-1" />
        <select
          className="filter-select"
          aria-label={__('per page')}
          value={pageSize}
          onChange={(e) => setPageSize(Number(e.target.value))}
        >
          {[10, 20, 50].map((n) => (
            <option key={n} value={n}>
              {n} {__('per page')}
            </option>
          ))}
        </select>
      </div>

      {/* Table */}
      {isLoading ? (
        <div className="p-8 text-center text-(--text-muted)">
          {__('Loading...')}
        </div>
      ) : results.length === 0 ? (
        <div className="empty-state">{__('No subscriptions found.')}</div>
      ) : (
        <div
          className="overflow-x-auto"
          role="region"
          aria-label={
            erasureReview ? __('Deletion request date') : __('Created')
          }
          tabIndex={0}
        >
          <table className="w-full">
            <thead className="table-thead">
              <tr>
                <th className="table-th">{__('Organization')}</th>
                <th className="table-th">{__('Plan')}</th>
                <th className="table-th">{__('Status')}</th>
                <th className="table-th">{__('Provider')}</th>
                <th className="table-th">{__('Period')}</th>
                <th className="table-th">{__('Created')}</th>
              </tr>
            </thead>
            <tbody>
              {results.map((sub) => (
                <tr key={sub.id} className="table-tr">
                  <td className="table-td">
                    {sub.orgName ?? sub.organizationId}
                    {sub.orgName && (
                      <code className="block text-xs break-all">
                        {sub.organizationId}
                      </code>
                    )}
                  </td>
                  <td className="table-td">
                    {PLAN_NAMES[sub.planId] ?? sub.planId}
                  </td>
                  <td className="table-td">
                    <span className={statusBadgeClass(sub.status)}>
                      {sub.status.charAt(0).toUpperCase() +
                        sub.status.slice(1).replace('_', ' ')}
                    </span>
                    {sub.erasureReview && (
                      <div className="mt-1 max-w-64 text-xs whitespace-normal">
                        <p>
                          {__(
                            'Check recurring payments with the provider. Local status alone cannot confirm cancellation.'
                          )}
                        </p>
                        {sub.erasureRequestedAt && (
                          <div>
                            {__('Deletion request date')}
                            <time
                              className="block"
                              dateTime={sub.erasureRequestedAt}
                            >
                              {sub.erasureRequestedAt.slice(0, 10)} UTC
                            </time>
                          </div>
                        )}
                        <code className="break-all">{sub.id}</code>
                      </div>
                    )}
                  </td>
                  <td className="table-td">{sub.providerId ?? '—'}</td>
                  <td className="table-td">
                    {sub.currentPeriodStart && sub.currentPeriodEnd
                      ? `${new Date(sub.currentPeriodStart).toLocaleDateString(undefined, { timeZone: 'UTC' })} – ${new Date(sub.currentPeriodEnd).toLocaleDateString(undefined, { timeZone: 'UTC' })}`
                      : '—'}
                  </td>
                  <td className="table-td">
                    {sub.createdAt
                      ? new Date(sub.createdAt).toLocaleDateString(undefined, {
                          timeZone: 'UTC',
                        })
                      : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Pagination */}
      {total > 0 && (
        <div className="pagination">
          <span className="text-sm text-(--text-muted)">
            {__('Showing {from} to {to} of {total} results', {
              from: showFrom,
              to: showTo,
              total,
            })}
          </span>
          <div className="flex gap-2">
            <button
              className="btn btn-secondary btn-sm"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              {__('Previous')}
            </button>
            <button
              className="btn btn-secondary btn-sm"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              {__('Next')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
