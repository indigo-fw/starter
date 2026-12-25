'use client';

import Link from 'next/link';

import { adminPanel } from '@/config/routes';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

const fmtCurrency = (cents: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
    cents / 100
  );

export function AffiliateOverview() {
  const __ = useAdminTranslations();
  const query = trpc.affiliates.getAffiliateStats.useQuery(undefined, {
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    refetchInterval: 60000,
    refetchOnWindowFocus: 'always',
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const { data, isLoading } = query;
  if (query.error)
    return (
      <div role="alert" className="card p-4">
        {__('Affiliate data unavailable.')}{' '}
        <button
          type="button"
          className="btn btn-sm"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {__('Retry')}
        </button>
      </div>
    );

  if (isLoading || query.isPlaceholderData) {
    return (
      <div className="card p-8 text-center text-(--text-muted)">
        {__('Loading...')}
      </div>
    );
  }

  // Null while this site has no partner programme.
  if (data === null) return null;
  if (
    !data ||
    (!data.activeAffiliates && !data.totalReferrals && !data.totalEarningsCents)
  ) {
    return (
      <div className="card">
        <div className="widget-header">
          <span>{__('Affiliates')}</span>
          <Link
            href={adminPanel.settingsAffiliates}
            className="btn btn-sm btn-secondary"
          >
            {__('Manage')}
          </Link>
        </div>
        <div className="empty-state">{__('No affiliates yet.')}</div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="widget-header">
        <span>{__('Affiliates')}</span>
        <Link
          href={adminPanel.settingsAffiliates}
          className="btn btn-sm btn-secondary"
        >
          {__('Manage')}
        </Link>
      </div>

      <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="card p-3">
          <div className="text-sm opacity-70">{__('Active Affiliates')}</div>
          <div className="stat-value mt-1 text-2xl [overflow-wrap:anywhere]">
            {data.activeAffiliates}
          </div>
        </div>
        <div className="card p-3">
          <div className="text-sm opacity-70">{__('Total Referrals')}</div>
          <div className="stat-value mt-1 text-2xl [overflow-wrap:anywhere]">
            {data.totalReferrals}
          </div>
        </div>
        <div className="card p-3">
          <div className="text-sm opacity-70">{__('Conversion Rate')}</div>
          <div className="stat-value mt-1 text-2xl [overflow-wrap:anywhere]">
            {data.conversionRate.toFixed(2)}%
          </div>
        </div>
        <div className="card p-3">
          <div className="text-sm opacity-70">{__('Total Earnings')}</div>
          <div className="stat-value mt-1 text-2xl [overflow-wrap:anywhere]">
            {fmtCurrency(data.totalEarningsCents)}
          </div>
        </div>
      </div>

      {data.topAffiliates.length > 0 && (
        <div className="p-4 pt-0">
          <div className="mb-2 text-sm font-semibold tracking-wide text-(--text-secondary) uppercase">
            {__('Top Affiliates')}
          </div>
          <div
            className="overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2"
            role="group"
            aria-label={__('Top Affiliates')}
            tabIndex={0}
          >
            <table className="w-full">
              <thead className="table-thead">
                <tr>
                  <th className="table-th">{__('Code')}</th>
                  <th className="table-th text-right">{__('Referrals')}</th>
                  <th className="table-th text-right">{__('Earnings')}</th>
                  <th className="table-th text-right">{__('Commission')}</th>
                </tr>
              </thead>
              <tbody>
                {data.topAffiliates.map((a) => (
                  <tr key={a.id} className="table-tr">
                    <td className="table-td font-mono text-sm">{a.code}</td>
                    <td className="table-td text-right">{a.totalReferrals}</td>
                    <td className="table-td text-right">
                      {fmtCurrency(a.totalEarningsCents)}
                    </td>
                    <td className="table-td text-right">
                      {a.commissionPercent}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
