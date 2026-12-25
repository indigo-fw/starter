'use client';

import { Fragment, useState } from 'react';

import { AcquisitionReport } from '@/core-affiliates/components/AcquisitionReport';
import { InviteReview } from '@/core-affiliates/components/InviteReview';
import { PartnerNetworks } from '@/core-affiliates/components/PartnerNetworks';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

export default function AffiliatesAdminPage() {
  const __ = useAdminTranslations();
  const [selected, setReview] = useState<{
    id: string;
    browserId: string;
  } | null>(null);
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState<string>('');

  const list = trpc.affiliates.adminList.useQuery(
    {
      page,
      pageSize: 20,
      status: statusFilter
        ? (statusFilter as 'active' | 'suspended' | 'banned')
        : undefined,
    },
    {
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchInterval: 60000,
      refetchOnWindowFocus: 'always',
      retry: false,
      staleTime: 0,
      refetchOnMount: 'always',
    }
  );
  const data =
    list.error ||
    list.isPlaceholderData ||
    list.isPaused ||
    list.isFetchedAfterMount === false ||
    !list.data?.browserId
      ? undefined
      : list.data;
  const review =
    selected && selected.browserId === data?.browserId ? selected.id : null;

  const utils = trpc.useUtils();
  const refresh = async () => {
    setReview(null);
    await Promise.all([
      utils.affiliates.adminList.invalidate(),
      utils.affiliates.adminGet.invalidate(),
      utils.affiliates.getAffiliateStats.invalidate(),
    ]);
  };
  const updateStatus = trpc.affiliates.updateStatus.useMutation({
    networkMode: 'always',
    retry: false,
    onSettled: refresh,
  });
  const updateCommission = trpc.affiliates.updateCommission.useMutation({
    networkMode: 'always',
    retry: false,
    onSettled: refresh,
  });
  const changeView = () => {
    setReview(null);
    updateStatus.reset();
    updateCommission.reset();
  };
  const busy =
    updateStatus.isPending || updateCommission.isPending || list.isFetching;
  const changeError =
    (updateStatus.error &&
      updateStatus.variables?.browserId === data?.browserId) ||
    (updateCommission.error &&
      updateCommission.variables?.browserId === data?.browserId);

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <h1 className="text-2xl font-bold text-(--text-primary)">
            {__('Affiliates')}
          </h1>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner">
          {data && (
            <Fragment key={data.browserId}>
              <AcquisitionReport />
              <PartnerNetworks />
              <InviteReview />
            </Fragment>
          )}
          {data?.programEnabled !== false && (
            <>
              <div className="mb-4 flex items-center justify-between">
                <select
                  aria-label={__('Status')}
                  className="filter-select"
                  value={statusFilter}
                  disabled={busy}
                  onChange={(e) => {
                    changeView();
                    setStatusFilter(e.target.value);
                    setPage(1);
                  }}
                >
                  <option value="">{__('All Statuses')}</option>
                  <option value="active">{__('Active')}</option>
                  <option value="suspended">{__('Suspended')}</option>
                  <option value="banned">{__('Banned')}</option>
                </select>
              </div>

              {review && data?.results.some((aff) => aff.id === review) && (
                <CommissionReview
                  key={JSON.stringify([data.browserId, review])}
                  id={review}
                  code={
                    data.results.find((aff) => aff.id === review)?.code ?? ''
                  }
                  close={() => setReview(null)}
                />
              )}
              {changeError && (
                <p role="alert">
                  {__('Could not update affiliate. Check the current status.')}
                </p>
              )}
              {list.error ? (
                <div role="alert">
                  {__('Affiliate data unavailable.')}{' '}
                  <button
                    className="btn btn-sm"
                    type="button"
                    disabled={list.isFetching}
                    onClick={() => void list.refetch()}
                  >
                    {__('Retry')}
                  </button>
                </div>
              ) : list.isLoading || !data ? (
                <p>{__('Loading...')}</p>
              ) : !data?.results.length ? (
                <div className="empty-state">
                  {__('No affiliates found')}
                  {page > 1 && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        changeView();
                        setPage((p) => p - 1);
                      }}
                    >
                      {__('Previous')}
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <div
                    className="card overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2"
                    role="group"
                    aria-label={__('Affiliates')}
                    tabIndex={0}
                  >
                    <table className="w-full">
                      <thead>
                        <tr className="table-thead">
                          <th className="table-th">{__('Code')}</th>
                          <th className="table-th">{__('Commission')}</th>
                          <th className="table-th">{__('Referrals')}</th>
                          <th className="table-th">{__('Earnings')}</th>
                          <th className="table-th">{__('Status')}</th>
                          <th className="table-th">{__('Actions')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.results.map((aff) => (
                          <tr key={aff.id} className="table-tr">
                            <td className="table-td font-mono">{aff.code}</td>
                            <td className="table-td">
                              {aff.commissionPercent}%
                              {aff.status !== 'banned' && (
                                <CommissionEditor
                                  key={JSON.stringify([
                                    data.browserId,
                                    aff.id,
                                    aff.code,
                                    aff.status,
                                    aff.commissionPercent,
                                  ])}
                                  current={aff.commissionPercent}
                                  code={aff.code}
                                  busy={Boolean(busy)}
                                  save={(commissionPercent) => {
                                    updateStatus.reset();
                                    updateCommission.mutate({
                                      browserId: data.browserId,
                                      id: aff.id,
                                      commissionPercent,
                                      expectedCommissionPercent:
                                        aff.commissionPercent,
                                    });
                                  }}
                                />
                              )}
                            </td>
                            <td className="table-td">{aff.totalReferrals}</td>
                            <td className="table-td">
                              ${(aff.totalEarningsCents / 100).toFixed(2)}
                            </td>
                            <td className="table-td">
                              <span
                                className={cn(
                                  'badge',
                                  aff.status === 'active'
                                    ? 'badge-published'
                                    : 'badge-draft'
                                )}
                              >
                                {aff.status === 'active'
                                  ? __('Active')
                                  : aff.status === 'suspended'
                                    ? __('Suspended')
                                    : aff.status === 'banned'
                                      ? __('Banned')
                                      : __('Unknown')}
                              </span>
                            </td>
                            <td className="table-td">
                              <button
                                type="button"
                                className="action-btn"
                                aria-expanded={review === aff.id}
                                onClick={() =>
                                  setReview(
                                    review === aff.id
                                      ? null
                                      : {
                                          id: aff.id,
                                          browserId: data.browserId,
                                        }
                                  )
                                }
                              >
                                {__('Check receipts')}
                              </button>
                              {aff.status === 'active' ? (
                                <button
                                  className="action-btn"
                                  onClick={() => {
                                    updateCommission.reset();
                                    updateStatus.mutate({
                                      browserId: data.browserId,
                                      id: aff.id,
                                      expectedStatus: 'active',
                                      status: 'suspended',
                                    });
                                  }}
                                  disabled={busy}
                                >
                                  {__('Suspend')}
                                </button>
                              ) : aff.status === 'suspended' ? (
                                <button
                                  className="action-btn"
                                  onClick={() => {
                                    updateCommission.reset();
                                    updateStatus.mutate({
                                      browserId: data.browserId,
                                      id: aff.id,
                                      expectedStatus: 'suspended',
                                      status: 'active',
                                    });
                                  }}
                                  disabled={busy}
                                >
                                  {__('Activate')}
                                </button>
                              ) : null}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {data.totalPages > 1 && (
                    <div className="pagination mt-4">
                      <button
                        className="btn btn-sm"
                        disabled={busy || page <= 1}
                        onClick={() => {
                          changeView();
                          setPage((p) => p - 1);
                        }}
                      >
                        {__('Previous')}
                      </button>
                      <span className="text-sm text-(--text-secondary)">
                        {__('Page {page} of {totalPages}', {
                          page,
                          totalPages: data.totalPages,
                        })}
                      </span>
                      <button
                        className="btn btn-sm"
                        disabled={busy || page >= data.totalPages}
                        onClick={() => {
                          changeView();
                          setPage((p) => p + 1);
                        }}
                      >
                        {__('Next')}
                      </button>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </main>
    </>
  );
}

function CommissionEditor({
  current,
  code,
  busy,
  save,
}: {
  current: number;
  code: string;
  busy: boolean;
  save: (value: number) => void;
}) {
  const __ = useAdminTranslations();
  const [draft, setDraft] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const label = __('Commission') + ' · ' + code;
  const dismiss = () => {
    setDraft(null);
    setReviewing(false);
  };
  if (draft === null)
    return (
      <button
        type="button"
        className="action-btn"
        disabled={busy}
        aria-label={__('Edit') + ' ' + label}
        onClick={() => setDraft(String(current))}
      >
        {__('Edit')}
      </button>
    );
  const value = Number(draft);
  const valid = /^(0|[1-9][0-9]?|100)$/.test(draft) && value !== current;
  return (
    <div
      role="group"
      aria-label={label}
      className="flex flex-wrap items-center gap-2"
    >
      {reviewing ? (
        <>
          <strong>
            {code} · {current}% → {value}%
          </strong>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!valid || busy}
            onClick={() => {
              if (!valid || busy) return;
              dismiss();
              save(value);
            }}
          >
            {__('Save')}
          </button>
        </>
      ) : (
        <>
          <input
            type="number"
            min={0}
            max={100}
            step={1}
            required
            inputMode="numeric"
            aria-label={label + ' (%)'}
            className="w-24 rounded border p-2"
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={!valid || busy}
            onClick={() => setReviewing(true)}
          >
            {__('Next')}
          </button>
        </>
      )}
      <button type="button" className="btn btn-sm" onClick={dismiss}>
        {__('Cancel')}
      </button>
    </div>
  );
}

function CommissionReview({
  id,
  code,
  close,
}: {
  id: string;
  code: string;
  close: () => void;
}) {
  const __ = useAdminTranslations();
  const [after, setAfter] = useState<string | undefined>();
  const query = trpc.affiliates.commissionReview.useQuery(
    { id, after },
    {
      retry: false,
      staleTime: 0,
      refetchOnMount: 'always',
      refetchOnWindowFocus: 'always',
      refetchInterval: 60000,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
    }
  );
  const data = query.data;
  return (
    <section
      className="card mb-4 space-y-3 p-4"
      aria-label={__('Commission review')}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="h3 [overflow-wrap:anywhere]">
          {__('Commission review')} · {code}
        </h2>
        <button className="btn btn-sm" type="button" onClick={close}>
          {__('Close')}
        </button>
      </div>
      <p>
        {__(
          'First eligible purchase in USD. This check does not authorize payouts.'
        )}
      </p>
      {query.isFetching ||
      query.isPlaceholderData ||
      query.isPaused ||
      query.isFetchedAfterMount === false ? (
        <p role="status">{__('Checking receipts...')}</p>
      ) : query.error ? (
        <p role="alert">{__('Cannot verify these receipts.')}</p>
      ) : !data ? (
        <p>{__('Receipt checks are disabled.')}</p>
      ) : (
        <>
          {!data.active && (
            <p role="alert">{__('This partner is inactive.')}</p>
          )}
          {data.countersMatch ? (
            <p>
              {__('Referral count and net commission agree with the journal.')}
            </p>
          ) : (
            <p role="alert">
              {__(
                'Partner totals disagree with the journal. Investigate before settlement.'
              )}
            </p>
          )}
          {data.rows.length === 0 ? (
            <p>{__('No referrals found.')}</p>
          ) : (
            <div
              className="overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2"
              role="group"
              aria-label={__('Commission review')}
              tabIndex={0}
            >
              <table className="w-full">
                <thead>
                  <tr>
                    {[
                      __('Referral'),
                      __('Receipt check'),
                      __('Purchase'),
                      __('Original rate'),
                      __('Commission'),
                      __('Recovered'),
                    ].map((label) => (
                      <th className="table-th" key={label}>
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((row) => (
                    <tr key={row.id}>
                      <td className="table-td font-mono">{row.id}</td>
                      <td className="table-td">
                        {row.state === 'matched'
                          ? __('Matched')
                          : row.state === 'reversed'
                            ? __('Reversed')
                            : row.state === 'waiting'
                              ? __('Awaiting a purchase')
                              : __('Needs review')}
                      </td>
                      {row.state === 'matched' || row.state === 'reversed' ? (
                        <>
                          <td className="table-td">
                            {(row.purchaseCents / 100).toFixed(2)}
                          </td>
                          <td className="table-td">{row.rate}%</td>
                          <td className="table-td">
                            {(row.commissionCents / 100).toFixed(2)}
                          </td>
                          <td className="table-td">
                            {(row.recoveredCents / 100).toFixed(2)}
                          </td>
                        </>
                      ) : (
                        <td className="table-td" colSpan={4}>
                          -
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {after && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAfter(undefined)}
            >
              {__('First page')}
            </button>
          )}
          {data.next && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAfter(data.next ?? undefined)}
            >
              {__('Next referrals')}
            </button>
          )}
        </>
      )}
      <button
        type="button"
        className="btn btn-sm"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        {__('Refresh')}
      </button>
    </section>
  );
}
