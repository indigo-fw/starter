'use client';

import { useLayoutEffect, useRef, useState } from 'react';

import { PaymentReviewInbox } from './PaymentReviewInbox';

import type { listCheckoutReviews } from '@/core-subscriptions/lib/checkout-reconciliation';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

type ReviewRow = Awaited<
  ReturnType<typeof listCheckoutReviews>
>['rows'][number];
function CheckoutReviewRow({
  row,
  busy,
  onReconcile,
}: {
  row: ReviewRow;
  busy: boolean;
  onReconcile: (value: {
    id: string;
    providerReference?: string;
    paymentReference?: string;
  }) => void;
}) {
  const __ = useAdminTranslations(),
    [reference, setReference] = useState(''),
    [paymentReference, setPaymentReference] = useState('');
  return (
    <tr className="border-t border-(--border-primary)">
      <td className="p-3">
        <span>
          {row.erased
            ? __('Erased account')
            : (row.organizationName ?? row.organizationId)}
        </span>
        <code className="block text-xs">{row.id}</code>
      </td>
      <td className="p-3">
        {row.providerId}
        <br />
        {row.kind === 'token_pack'
          ? __('Token pack')
          : __('Subscription')}: {row.packId ?? row.planId}
      </td>
      <td className="p-3">
        {__('Checkout')}: {row.status}
        <br />
        {__('Payment')}: {row.paymentStatus}
        <br />
        {__('Tokens credited')}: {row.allowanceCredited ? __('Yes') : __('No')}
      </td>
      <td className="p-3">
        {row.lastInspectionState ?? __('Not checked')}
        <br />
        {row.lastInspectionAt?.toISOString() ?? ''}
      </td>
      <td className="p-3">
        {row.recoveryBlocked || (row.erased && !row.erasedRecoveryAvailable) ? (
          <span>{__('Separate financial review required')}</span>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              onReconcile({
                id: row.id,
                ...(row.providerId === 'nowpayments' &&
                  paymentReference.trim() && {
                    paymentReference: paymentReference.trim(),
                  }),
                ...(!row.providerReference && {
                  providerReference: reference.trim(),
                }),
              });
            }}
          >
            {row.providerReference ? (
              <code className="block text-xs break-all">
                {row.providerReference}
              </code>
            ) : (
              <label className="block">
                {__('Processor checkout reference')}
                <input
                  required
                  maxLength={255}
                  pattern="[a-zA-Z0-9_:\-]+"
                  className="mt-1 w-full rounded border border-(--border-primary) bg-(--bg-primary) p-2"
                  value={reference}
                  onChange={(event) => setReference(event.target.value)}
                  autoComplete="off"
                />
              </label>
            )}
            {row.providerId === 'nowpayments' && (
              <label className="mt-2 block">
                {__('NOWPayments payment ID (optional if already recorded)')}
                <input
                  maxLength={40}
                  pattern="[0-9]+"
                  className="mt-1 w-full rounded border border-(--border-primary) bg-(--bg-primary) p-2"
                  autoComplete="off"
                  value={paymentReference}
                  onChange={(event) => setPaymentReference(event.target.value)}
                />
              </label>
            )}
            <button
              type="submit"
              disabled={busy}
              className="mt-2 rounded border border-(--border-primary) px-3 py-2 disabled:opacity-50"
            >
              {row.erased
                ? __('Inspect payment only')
                : __('Inspect and recover')}
            </button>
          </form>
        )}
      </td>
    </tr>
  );
}
export function CheckoutReviewPanel() {
  const __ = useAdminTranslations(),
    [page, setPage] = useState(1),
    [includeResolved, setIncludeResolved] = useState(false);
  const query = trpc.billing.listCheckoutReviews.useQuery(
    { page, pageSize: 25, includeResolved },
    {
      retry: false,
      staleTime: 0,
      refetchOnMount: 'always',
      refetchOnWindowFocus: true,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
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
  const recover = trpc.billing.reconcileCheckout.useMutation({
    retry: false,
    networkMode: 'always',
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    onSettled: async (_data, _error, input) => {
      if (!input.browserId || input.browserId !== active.current) return;
      await query.refetch();
    },
  });
  // A refresh may now belong to another operator while the old mutation settles.
  const currentAttempt =
    !!current?.browserId && recover.variables?.browserId === current.browserId;
  const denied =
    !!query.error ||
    ((currentAttempt || !current?.browserId || !recover.variables?.browserId) &&
      (recover.error?.data?.code === 'FORBIDDEN' ||
        recover.error?.data?.code === 'UNAUTHORIZED'));
  const reviews = denied || !current?.browserId ? undefined : current;
  const busy = recover.isPending || query.isFetching;
  return (
    <section
      aria-label={__('Checkout recovery')}
      className="rounded-lg border border-(--border-primary) p-4"
    >
      {reviews?.browserId && (
        <PaymentReviewInbox browserId={reviews.browserId} />
      )}
      <h2 className="text-lg font-semibold">{__('Checkout recovery')}</h2>
      <p className="mt-2 text-sm">
        {__(
          'Inspect the processor and retry verified fulfilment. An unpaid or unknown result keeps the checkout unresolved. This action does not create a charge.'
        )}
      </p>
      <label className="my-3 flex gap-2">
        <input
          type="checkbox"
          checked={includeResolved}
          disabled={busy || denied}
          onChange={(event) => {
            recover.reset();
            setIncludeResolved(event.target.checked);
            setPage(1);
          }}
        />
        {__('Include resolved checkouts')}
      </label>
      {denied ? (
        <p role="alert">{__('Payment review is unavailable.')}</p>
      ) : (
        currentAttempt &&
        recover.error && (
          <p role="alert">{__('Separate financial review required')}</p>
        )
      )}
      {!denied && currentAttempt && recover.data && (
        <p role="status">
          {__('Processor result')}: {recover.data.inspection}. {__('Checkout')}:{' '}
          {recover.data.checkout?.status ?? __('Unavailable')}. {__('Payment')}:{' '}
          {recover.data.checkout?.paymentStatus ?? __('Unknown')}.
        </p>
      )}
      {query.isLoading || (!denied && !reviews) ? (
        <p>{__('Loading...')}</p>
      ) : reviews?.rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                <th scope="col" className="p-3">
                  {__('Account and checkout')}
                </th>
                <th scope="col" className="p-3">
                  {__('Processor and product')}
                </th>
                <th scope="col" className="p-3">
                  {__('Fulfilment')}
                </th>
                <th scope="col" className="p-3">
                  {__('Last inspection')}
                </th>
                <th scope="col" className="p-3">
                  {__('Recovery')}
                </th>
              </tr>
            </thead>
            <tbody>
              {reviews.rows.map((row) => (
                <CheckoutReviewRow
                  key={JSON.stringify([
                    reviews.browserId,
                    row.id,
                    row.erased,
                    row.recoveryBlocked,
                    row.erasedRecoveryAvailable,
                    row.providerReference,
                    row.providerId,
                    row.organizationId,
                    row.kind,
                    row.packId,
                    row.planId,
                    row.status,
                    row.paymentStatus,
                    row.allowanceCredited,
                  ])}
                  row={row}
                  busy={busy}
                  onReconcile={(value) =>
                    recover.mutate({ ...value, browserId: reviews.browserId })
                  }
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        !denied && <p>{__('No checkouts match this view.')}</p>
      )}
      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          disabled={denied || page <= 1 || busy}
          onClick={() => {
            recover.reset();
            setPage((value) => value - 1);
          }}
        >
          {__('Previous')}
        </button>
        <span>
          {__('Page')} {page}
        </span>
        <button
          type="button"
          disabled={!reviews || page * 25 >= reviews.total || busy}
          onClick={() => {
            recover.reset();
            setPage((value) => value + 1);
          }}
        >
          {__('Next')}
        </button>
      </div>
    </section>
  );
}
