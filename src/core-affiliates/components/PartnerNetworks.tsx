'use client';

import { type FormEvent, useState } from 'react';

import { useConfirm } from '@/core/hooks';
import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

const EMPTY = { search: '', startDate: '', endDate: '' };

/** Partners without an account here. Outside networks bring and pay them. */
export function PartnerNetworks() {
  const __ = useAdminTranslations();
  const locale = usePublicLocale();
  const confirm = useConfirm();
  const [draft, setDraft] = useState(EMPTY);
  const [filter, setFilter] = useState(EMPTY);
  const [page, setPage] = useState(1);
  const list = trpc.affiliates.partnerCodes.useQuery({
    page,
    search: filter.search || undefined,
    startDate: filter.startDate || undefined,
    endDate: filter.endDate || undefined,
  });
  const utils = trpc.useUtils();
  const retry = trpc.affiliates.retryPartnerReports.useMutation({
    onSettled: () => utils.affiliates.partnerCodes.invalidate(),
  });
  const { data } = list;
  if (data === null) return null;
  const number = (value: number) => value.toLocaleString(locale);
  const amount = (cents: number, currency: string) =>
    new Intl.NumberFormat(locale, { style: 'currency', currency }).format(
      cents / 100
    );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setPage(1);
    setFilter({ ...draft, search: draft.search.trim() });
  };
  return (
    <section className="card mb-6 p-4" aria-labelledby="partner-networks">
      <h2 id="partner-networks" className="h2">
        {__('Partner networks')}
      </h2>
      <p className="mt-1 max-w-3xl text-sm text-(--text-secondary)">
        {__(
          'Partners who are paid by an outside network. The dates choose when members joined. Payments include the ones copied from the earlier application, which has already reported them.'
        )}
      </p>
      {data && (
        <p className="mt-2 text-sm" role="status">
          {!data.enabled
            ? __(
                'This server sends no reports. Only the primary biller with live payments does.'
              )
            : data.networks.length
              ? __('Reports are sent to {networks}.', {
                  networks: data.networks.join(', '),
                })
              : __('No partner network has credentials here.')}
        </p>
      )}
      <form onSubmit={submit} className="my-4 flex flex-wrap items-end gap-3">
        <label className="flex min-w-48 flex-1 flex-col gap-1 text-sm">
          {__('Partner code or network')}
          <input
            className="input"
            maxLength={255}
            value={draft.search}
            onChange={(event) =>
              setDraft({ ...draft, search: event.target.value })
            }
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          {__('Joined from')}
          <input
            type="date"
            className="input"
            value={draft.startDate}
            onChange={(event) =>
              setDraft({ ...draft, startDate: event.target.value })
            }
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          {__('Joined until')}
          <input
            type="date"
            className="input"
            value={draft.endDate}
            onChange={(event) =>
              setDraft({ ...draft, endDate: event.target.value })
            }
          />
        </label>
        <button type="submit" className="btn btn-secondary">
          {__('Show')}
        </button>
      </form>
      {(list.error || retry.error) && (
        <p role="alert" className="mb-3 text-sm text-danger-600">
          {(list.error ?? retry.error)?.message}
        </p>
      )}
      <div
        className="overflow-x-auto focus-visible:outline-2"
        role="group"
        aria-label={__('Partner networks')}
        tabIndex={0}
      >
        <table className="w-full min-w-[44rem] text-sm">
          <thead className="table-thead">
            <tr>
              <th className="table-th">{__('Code')}</th>
              <th className="table-th">{__('Network')}</th>
              <th className="table-th text-right">{__('Members')}</th>
              <th className="table-th text-right">{__('Paid')}</th>
              <th className="table-th text-right">{__('Payments')}</th>
              <th className="table-th text-right">{__('Refunds')}</th>
              <th className="table-th">{__('Reports')}</th>
            </tr>
          </thead>
          <tbody>
            {data?.items.map((row) => (
              <tr key={row.code} className="table-tr align-top">
                <td className="table-td max-w-56 font-mono break-all">
                  {row.code}
                </td>
                <td className="table-td">{row.network ?? __('Unknown')}</td>
                <td className="table-td text-right">{number(row.members)}</td>
                <td className="table-td text-right">{number(row.buyers)}</td>
                <td className="table-td text-right whitespace-nowrap">
                  {row.money.map((sum) => (
                    <div key={sum.currency}>
                      {amount(sum.cents, sum.currency)}
                    </div>
                  ))}
                </td>
                <td className="table-td text-right whitespace-nowrap">
                  {row.money
                    .filter((sum) => sum.refunded > 0)
                    .map((sum) => (
                      <div key={sum.currency}>
                        {amount(sum.refunded, sum.currency)}
                      </div>
                    ))}
                </td>
                <td className="table-td">
                  {__('{sent} sent, {waiting} waiting, {failed} failed', {
                    sent: number(row.sent),
                    waiting: number(row.waiting),
                    failed: number(row.failed),
                  })}
                  {row.failed > 0 && (
                    <div className="mt-1 text-xs text-(--text-secondary)">
                      {row.lastError}{' '}
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={retry.isPending || !data.enabled}
                        onClick={async () => {
                          if (
                            await confirm({
                              title: __('Send the failed reports again?'),
                              message: __(
                                'The network may pay the partner for them.'
                              ),
                              confirmLabel: __('Send again'),
                            })
                          )
                            retry.mutate({ code: row.code });
                        }}
                      >
                        {__('Send again')}
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {data?.items.length === 0 && (
              <tr>
                <td className="table-td" colSpan={7}>
                  {__('No partner codes match.')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          disabled={page === 1 || list.isFetching}
          onClick={() => setPage(page - 1)}
        >
          {__('Previous')}
        </button>
        <span className="text-sm">{__('Page {page}', { page })}</span>
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          disabled={!data?.more || list.isFetching}
          onClick={() => setPage(page + 1)}
        >
          {__('Next')}
        </button>
      </div>
    </section>
  );
}
