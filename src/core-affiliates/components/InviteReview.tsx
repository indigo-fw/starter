'use client';
import { useState } from 'react';

import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export function InviteReview() {
  const __ = useAdminTranslations();
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button
        type="button"
        className="btn btn-ghost mb-4"
        onClick={() => setOpen(true)}
      >
        {__('Check member invites')}
      </button>
    );
  return <InviteChecks close={() => setOpen(false)} />;
}

function InviteChecks({ close }: { close: () => void }) {
  const __ = useAdminTranslations();
  const [page, setPage] = useState(1);
  const result = trpc.affiliates.inviteReview.useQuery(
    { page },
    {
      retry: false,
      staleTime: 0,
      refetchOnMount: 'always',
      refetchOnWindowFocus: 'always',
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchInterval: 60000,
    }
  );
  const states = {
    waiting: __('Waiting for a qualifying payment'),
    recorded: __('Payment matches reward record'),
    reversed: __('Refund matches reversal record'),
    refund: __('Refund awaiting reconciliation'),
    pending: __('Payment awaiting reconciliation'),
    account: __('Check ownership and account status'),
    attribution: __('Check signup attribution'),
    receipt: __('Check payment evidence'),
  };
  return (
    <section
      className="card mb-4 space-y-3 p-4"
      aria-label={__('Member invite review')}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="h3">{__('Member invite review')}</h2>
        <button type="button" className="btn btn-ghost" onClick={close}>
          {__('Close')}
        </button>
      </div>
      <p>
        {__(
          'Checks signup and payment evidence only. Wallet balances are unchanged.'
        )}
      </p>
      {result.error ? (
        <p role="alert">{__('Invite checks unavailable')}</p>
      ) : result.isFetching ||
        result.isPlaceholderData ||
        result.isPaused ||
        result.isFetchedAfterMount === false ? (
        <p role="status">{__('Loading...')}</p>
      ) : !result.data ? (
        <p>{__('Invite checks unavailable')}</p>
      ) : (
        <>
          {result.data.rows.length === 0 ? (
            <p>{__('No invite claims found.')}</p>
          ) : (
            <div
              className="overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2"
              role="group"
              aria-label={__('Member invite review')}
              tabIndex={0}
            >
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col" className="table-th">
                      {__('Case reference')}
                    </th>
                    <th scope="col" className="table-th">
                      {__('Claim date (UTC)')}
                    </th>
                    <th scope="col" className="table-th">
                      {__('Status')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {result.data.rows.map((row) => (
                    <tr key={row.reference}>
                      <td className="table-td font-mono">{row.reference}</td>
                      <td className="table-td">{row.day}</td>
                      <td className="table-td">{states[row.state]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              {__('Previous invites')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={!result.data.more || page >= 100000}
              onClick={() => setPage(page + 1)}
            >
              {__('Next invites')}
            </button>
          </div>
        </>
      )}
      <button
        type="button"
        className="btn"
        disabled={result.isFetching}
        onClick={() => void result.refetch()}
      >
        {__('Recheck invites')}
      </button>
    </section>
  );
}
