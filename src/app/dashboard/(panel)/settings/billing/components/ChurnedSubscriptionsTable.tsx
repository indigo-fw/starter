'use client';

import { useEffect, useMemo, useState } from 'react';

import { IS_ACTIVE, activeAria } from '@/core/lib/active-props';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

interface ChurnedSubscriptionsTableProps {
  from?: string;
  to?: string;
}

const PLAN_NAMES: Record<string, string> = {
  free: 'Free',
  starter: 'Starter',
  pro: 'Pro',
  enterprise: 'Enterprise',
};

const tabs = [
  { key: 'all', label: 'All' },
  { key: 'canceled', label: 'Canceled' },
  { key: 'past_due', label: 'Past due' },
  { key: 'unpaid', label: 'Unpaid' },
] as const;

type TabKey = (typeof tabs)[number]['key'];

function statusBadgeClass(status: string): string {
  if (status === 'past_due') return 'badge badge-scheduled';
  return 'badge badge-draft';
}

export function ChurnedSubscriptionsTable({
  from,
  to,
}: ChurnedSubscriptionsTableProps) {
  const __ = useAdminTranslations();
  const [activeTab, setActiveTab] = useState<TabKey>('all');
  const [erasureReview, setErasureReview] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  // Reset page to 1 when filters change (adjust state during render — React docs pattern)
  const filterKey = `${erasureReview}|${activeTab}|${debouncedSearch}|${pageSize}|${from}|${to}`;
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey);
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey);
    if (page !== 1) setPage(1);
  }

  const { data, isLoading, isError, error } = trpc.billing.listChurned.useQuery(
    {
      page,
      pageSize,
      type: activeTab,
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

  const canceledCount = data?.typeCounts?.canceled ?? 0;
  const pastDueCount = data?.typeCounts?.past_due ?? 0;
  const unpaidCount = data?.typeCounts?.unpaid ?? 0;
  const allCount = canceledCount + pastDueCount + unpaidCount;

  const tabCounts: Record<TabKey, number> = useMemo(
    () => ({
      all: allCount,
      canceled: canceledCount,
      past_due: pastDueCount,
      unpaid: unpaidCount,
    }),
    [allCount, canceledCount, pastDueCount, unpaidCount]
  );

  if (isError || error)
    return <p role="alert">{__('Payment review is unavailable.')}</p>;
  const results = data?.results ?? [];
  const total = data?.total ?? 0;
  const totalPages = data?.totalPages ?? 1;
  const showFrom = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const showTo = Math.min(page * pageSize, total);

  const statusLabel = (status: string) => {
    if (status === 'canceled') return __('Canceled');
    if (status === 'past_due') return __('Past due');
    return __('Unpaid');
  };

  return (
    <div className="card overflow-hidden">
      <div className="widget-header">
        <h2 className="font-semibold text-(--text-primary)">
          {__('Canceled')} · {__('Past due')} · {__('Unpaid')}
          {erasureReview && <span> · {__('Deletion request date')} (UTC)</span>}
        </h2>
      </div>
      {/* Tab bar */}
      <div role="tablist" className="status-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            className={cn('status-tab', activeTab === tab.key && IS_ACTIVE)}
            onClick={() => setActiveTab(tab.key)}
            {...activeAria(activeTab === tab.key, 'tab')}
          >
            {__(tab.label)} ({tabCounts[tab.key]})
          </button>
        ))}
      </div>

      <label className="flex items-center gap-2 px-4 pt-3 text-sm">
        <input
          type="checkbox"
          checked={erasureReview}
          onChange={(event) => setErasureReview(event.target.checked)}
        />
        <span>{__('Review billing after account deletion')}</span>
      </label>
      {/* Search */}
      <div className="border-b border-(--border-primary) p-4">
        <input
          className="search-input max-w-80"
          aria-label={__('Search by organization...')}
          maxLength={200}
          type="text"
          placeholder={__('Search by organization...')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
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
            erasureReview ? __('Deletion request date') : __('Updated')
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
                <th className="table-th">{__('Updated')} (UTC)</th>
                <th className="table-th">{__('Created')} (UTC)</th>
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
                      {statusLabel(sub.status)}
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
                    {sub.updatedAt
                      ? new Date(sub.updatedAt).toLocaleDateString(undefined, {
                          timeZone: 'UTC',
                        })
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
          <div className="flex items-center gap-2">
            <select
              className="filter-select"
              aria-label={__('per page')}
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
            >
              {[10, 20, 50].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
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
