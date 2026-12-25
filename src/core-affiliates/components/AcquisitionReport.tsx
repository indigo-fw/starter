'use client';
import { useState } from 'react';

import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

type Group =
  | 'utm_source'
  | 'utm_medium'
  | 'utm_campaign'
  | 'ref_code'
  | 'offer_id'
  | 'referrer'
  | 'landing_page';
const money = (cents: number) => (cents / 100).toFixed(2);
export function AcquisitionReport() {
  const __ = useAdminTranslations();
  const [open, setOpen] = useState(false);
  return (
    <section className="mb-4">
      <button
        type="button"
        className="btn btn-secondary"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? __('Close acquisition report') : __('Acquisition report')}
      </button>
      {open && <Results />}
    </section>
  );
}
function Results() {
  const __ = useAdminTranslations();
  const [groupBy, setGroup] = useState<Group>('utm_source');
  const [splitByEntry, split] = useState(false);
  const [startDate, start] = useState('');
  const [endDate, end] = useState('');
  const [page, setPage] = useState(1);
  const invalid = !!startDate && !!endDate && startDate > endDate;
  const result = trpc.attributions.breakdown.useQuery(
    {
      groupBy,
      includeGuests: true,
      splitByEntry,
      startDate: startDate || undefined,
      endDate: endDate || undefined,
      page,
    },
    {
      enabled: !invalid,
      retry: false,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchOnWindowFocus: 'always',
      refetchOnMount: 'always',
      staleTime: 0,
      refetchInterval: 60000,
    }
  );
  const rows =
    invalid ||
    result.error ||
    result.isFetching ||
    result.isPlaceholderData ||
    result.isPaused ||
    result.isFetchedAfterMount === false
      ? undefined
      : result.data;
  return (
    <div className="card mt-3 space-y-3 p-4">
      <p>
        {__(
          'First touch by account in UTC. Guests are unregistered accounts. Conversion is buyers divided by signups.'
        )}
      </p>
      <p className="text-sm text-(--text-muted)">
        {__(
          'App records only. External refunds, disputes, fees and commissions may be missing. Review items are excluded.'
        )}
      </p>
      <div className="flex flex-wrap gap-3">
        <label>
          {__('Group by')}{' '}
          <select
            className="filter-select"
            value={groupBy}
            onChange={(e) => {
              const v = e.target.value;
              if (
                v === 'utm_source' ||
                v === 'utm_medium' ||
                v === 'utm_campaign' ||
                v === 'ref_code' ||
                v === 'offer_id' ||
                v === 'referrer' ||
                v === 'landing_page'
              ) {
                setGroup(v);
                if (v === 'landing_page') split(false);
                setPage(1);
              }
            }}
          >
            <option value="utm_source">{__('Source')}</option>
            <option value="utm_medium">{__('UTM medium')}</option>
            <option value="utm_campaign">{__('Campaign')}</option>
            <option value="offer_id">{__('Network offer ID')}</option>
            <option value="referrer">{__('Referring site')}</option>
            <option value="landing_page">{__('Entry page')}</option>
            <option value="ref_code">{__('Referral code')}</option>
          </select>
        </label>
        {groupBy !== 'landing_page' && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={splitByEntry}
              onChange={(e) => {
                split(e.target.checked);
                setPage(1);
              }}
            />
            {__('Break down by entry page')}
          </label>
        )}
        <label>
          {__('From')}{' '}
          <input
            type="date"
            value={startDate}
            onChange={(e) => {
              start(e.target.value);
              setPage(1);
            }}
          />
        </label>
        <label>
          {__('Through')}{' '}
          <input
            type="date"
            value={endDate}
            onChange={(e) => {
              end(e.target.value);
              setPage(1);
            }}
          />
        </label>
      </div>
      {invalid ? (
        <p role="alert">
          {__('Choose an end date on or after the start date.')}
        </p>
      ) : result.error ? (
        <p role="alert">
          {__('Acquisition report unavailable.')}{' '}
          <button
            type="button"
            className="underline"
            onClick={() => void result.refetch()}
          >
            {__('Retry')}
          </button>
        </p>
      ) : !rows ? (
        <p role="status">{__('Loading...')}</p>
      ) : !rows.length ? (
        <p>{__('No matching accounts.')}</p>
      ) : (
        <>
          {!rows[0]?.recorded && (
            <p role="status">
              {__(
                'Receipt evidence is unavailable. Showing account counts only.'
              )}
            </p>
          )}
          <div
            className="overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2"
            role="group"
            aria-label={__('Acquisition report')}
            tabIndex={0}
          >
            <table className="w-full">
              <thead>
                <tr className="table-thead">
                  {[
                    __('Channel'),
                    ...(splitByEntry ? [__('Entry page')] : []),
                    __('Guests'),
                    __('Signups'),
                    __('Buyers'),
                    __('Conversion'),
                    __('Net USD'),
                    __('Net EUR'),
                    __('Refunds USD'),
                    __('Refunds EUR'),
                    __('Charges to review'),
                  ].map((name) => (
                    <th key={name} className="table-th">
                      {name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={JSON.stringify([row.label, row.entryPage])}
                    className="table-tr"
                  >
                    <th scope="row" className="table-td break-all">
                      {row.label}
                    </th>
                    {splitByEntry && (
                      <td className="table-td break-all">
                        {row.entryPage ?? __('Unavailable')}
                      </td>
                    )}
                    <td className="table-td">{row.guests}</td>
                    <td className="table-td">{row.signups}</td>
                    <td className="table-td">{row.paidUsers ?? '-'}</td>
                    <td className="table-td">
                      {row.conversionRate === null
                        ? '-'
                        : row.conversionRate + '%'}
                    </td>
                    <td className="table-td">
                      {row.recorded ? money(row.recorded.usd) : '-'}
                    </td>
                    <td className="table-td">
                      {row.recorded ? money(row.recorded.eur) : '-'}
                    </td>
                    <td className="table-td">
                      {row.recorded ? money(row.recorded.refundedUsd) : '-'}
                    </td>
                    <td className="table-td">
                      {row.recorded ? money(row.recorded.refundedEur) : '-'}
                    </td>
                    <td className="table-td">{row.recorded?.held ?? '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="flex gap-2">
        {page > 1 && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setPage(page - 1)}
          >
            {__('Previous')}
          </button>
        )}
        {page < 10000 && rows?.[0]?.hasMore && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setPage(page + 1)}
          >
            {__('Next')}
          </button>
        )}
      </div>
    </div>
  );
}
