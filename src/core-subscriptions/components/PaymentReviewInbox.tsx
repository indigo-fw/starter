'use client';
import { useLayoutEffect, useRef, useState } from 'react';

import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export function PaymentReviewInbox({ browserId }: { browserId: string }) {
  return <ScopedInbox key={browserId} browserId={browserId} />;
}
function ScopedInbox({ browserId }: { browserId: string }) {
  const __ = useAdminTranslations();
  const [open, setOpen] = useState(false);
  return (
    <section className="mb-5 space-y-3 border-b border-(--border-primary) pb-4">
      <button
        className="btn btn-secondary"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {__('Refunds and disputes')}
      </button>
      {open && <Inbox browserId={browserId} />}
    </section>
  );
}
function Inbox({ browserId }: { browserId: string }) {
  const __ = useAdminTranslations();
  const [environment, setEnvironment] = useState<'test' | 'live'>('live');
  const [acknowledged, setAcknowledged] = useState(false);
  const [charge, setCharge] = useState('');
  const [search, setSearch] = useState('');
  const [after, setAfter] = useState<string>();
  const utils = trpc.useUtils();
  const query = trpc.billing.paymentInbox.useQuery(
    {
      browserId,
      environment,
      acknowledged,
      charge: charge || undefined,
      after,
    },
    {
      retry: false,
      staleTime: 0,
      refetchOnMount: 'always',
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchOnWindowFocus: true,
      refetchInterval: typeof window === 'undefined' ? false : 60000,
    }
  );
  const current =
    query.error ||
    query.isPlaceholderData ||
    query.isFetchedAfterMount === false
      ? undefined
      : query.data;
  const active = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = current?.browserId;
    return () => {
      active.current = undefined;
    };
  }, [current?.browserId]);
  const update = trpc.billing.reviewPaymentNotice.useMutation({
    retry: false,
    networkMode: 'always',
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    onSettled: async (_data, _error, input) => {
      if (!input.browserId || input.browserId !== active.current) return;
      await utils.billing.paymentInbox.invalidate();
    },
  });
  const denied =
    !!query.error ||
    (current !== undefined && current.browserId !== browserId) ||
    update.error?.data?.code === 'FORBIDDEN' ||
    update.error?.data?.code === 'UNAUTHORIZED';
  if (denied) return <p role="alert">{__('Payment review is unavailable.')}</p>;
  const rows = current;
  const busy = update.isPending || query.isFetching;
  function reset() {
    setAfter(undefined);
    update.reset();
  }
  return (
    <>
      <p className="text-sm">
        {__(
          'Review each notice against the processor. Refund figures are cumulative for one charge. Never add them together. Marking a notice reviewed has no financial effect.'
        )}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label>
          {__('Environment')}
          <select
            className="select block"
            value={environment}
            disabled={busy}
            onChange={(event) => {
              setEnvironment(event.target.value === 'test' ? 'test' : 'live');
              setSearch('');
              setCharge('');
              reset();
            }}
          >
            <option value="live">{__('Live payments')}</option>
            <option value="test">{__('Test payments')}</option>
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={acknowledged}
            disabled={busy}
            onChange={(event) => {
              setAcknowledged(event.target.checked);
              reset();
            }}
          />{' '}
          {__('Show reviewed notices')}
        </label>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) {
              setCharge(search.trim());
              reset();
            }
          }}
        >
          <label>
            {__('Exact charge ID')}
            <input
              className="input block"
              maxLength={255}
              pattern={'[a-zA-Z0-9_\\-]+'}
              value={search}
              disabled={busy}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          <button className="btn btn-secondary" type="submit" disabled={busy}>
            {__('Filter')}
          </button>
        </form>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() => {
            update.reset();
            void query.refetch();
          }}
        >
          {__('Refresh notices')}
        </button>
      </div>
      {update.error && (
        <p role="alert">
          {__(
            'Review changed or could not be saved. Refresh and check the notice.'
          )}
        </p>
      )}
      {query.isLoading && <p role="status">{__('Loading...')}</p>}
      {rows &&
        (rows.items.length ? (
          <ul className="space-y-3">
            {rows.items.map((row) => (
              <li
                key={row.id}
                className="space-y-1 rounded-lg border border-(--border-primary) p-3 text-sm break-all"
              >
                <strong>
                  {row.dispute ? __('Dispute') : __('Cumulative refund')} ·{' '}
                  {row.currency} {row.amount}
                  {row.original !== null ? ' / ' + row.original : ''}{' '}
                  {__('minor units')}
                </strong>
                <p>
                  {row.kind} {row.status} · {row.occurred} UTC
                </p>
                <p>
                  {row.provider} · {row.account} · {row.event}
                </p>
                <p>
                  {row.charge} {row.payment} {row.dispute}
                </p>
                {row.acknowledged && (
                  <p>
                    {__('Reviewed')} · {row.acknowledged} UTC
                  </p>
                )}
                <button
                  type="button"
                  disabled={busy}
                  className="btn btn-secondary"
                  onClick={() =>
                    update.mutate({
                      id: row.id,
                      browserId,
                      revision: row.revision,
                      environment,
                      acknowledged: !acknowledged,
                    })
                  }
                >
                  {acknowledged ? __('Reopen notice') : __('Mark reviewed')}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p role="status">{__('No notices match these filters.')}</p>
        ))}
      <div className="flex gap-2">
        {after && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            onClick={reset}
          >
            {__('First page of notices')}
          </button>
        )}
        {rows?.next && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => setAfter(rows.next)}
          >
            {__('Older notices')}
          </button>
        )}
      </div>
    </>
  );
}
