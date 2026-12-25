'use client';
import { useLayoutEffect, useRef, useState } from 'react';

import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

const reasons = [
  'too_expensive',
  'not_using',
  'not_personal',
  'technical_issues',
  'found_another',
  'other',
] as const;
type Feedback = { reason?: (typeof reasons)[number]; note?: string };

// Keep optional notes inside this review. A quote change or closing the panel discards them.
function CancellationReview({
  confirm,
  close,
  failed,
}: {
  confirm: (value?: Feedback) => void;
  close: () => void;
  failed: boolean;
}) {
  const __ = useBlankTranslations();
  const [reason, setReason] = useState('');
  const disclosure = useRef<HTMLDetailsElement>(null);
  const [note, setNote] = useState('');
  const labels = {
    too_expensive: __('Too expensive'),
    not_using: __('Not using enough'),
    not_personal: __('Expected something else'),
    technical_issues: __('Technical issues'),
    found_another: __('Found alternative'),
    other: __('Other'),
  };
  const selected = reasons.find((r) => r === reason);
  const trimmed = note.trim();
  return (
    <>
      {!failed && (
        <details className="w-full space-y-3" ref={disclosure}>
          <summary className="min-h-11 cursor-pointer py-2 font-medium focus-visible:outline-2">
            {__('Why are you leaving?')}
          </summary>
          <label className="block space-y-1">
            <span>{__('Reason')}</span>
            <select
              className="input w-full"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            >
              <option value="">{__('Skip')}</option>
              {reasons.map((key) => (
                <option key={key} value={key}>
                  {labels[key]}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span>{__('Tell us more (optional)...')}</span>
            <textarea
              className="input min-h-24 w-full"
              autoComplete="off"
              maxLength={2000}
              value={note}
              onChange={(e) => setNote(e.target.value.replaceAll('\0', ''))}
            />
          </label>
        </details>
      )}
      <button
        className="btn btn-secondary"
        type="button"
        onClick={() =>
          confirm(
            !failed && disclosure.current?.open && (selected || trimmed)
              ? {
                  ...(selected ? { reason: selected } : {}),
                  ...(trimmed ? { note: trimmed } : {}),
                }
              : undefined
          )
        }
      >
        {__('Confirm cancellation')}
      </button>
      <button className="btn btn-secondary" type="button" onClick={close}>
        {__('Go back')}
      </button>
    </>
  );
}

export function MembershipDecisions({ busy = false }: { busy?: boolean }) {
  const __ = useBlankTranslations();
  const utils = trpc.useUtils();
  const query = trpc.billing.membershipTerms.useQuery(undefined, {
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const currentQuote =
    query.isFetchedAfterMount &&
    !query.isPlaceholderData &&
    !query.error &&
    !query.data?.canceled
      ? query.data?.quote
      : null;
  const [review, setReview] = useState<string | null>(null);
  // Reopening the same quote after a failed read still requires a new review.
  if (review !== null && review !== currentQuote) setReview(null);
  const save = trpc.billing.decideMembership.useMutation({
    retry: false,
    networkMode: 'always',
    onSuccess: () => {
      if (active.current) setReview(null);
    },
    onSettled: async () => {
      if (!active.current) return;
      await Promise.all([
        query.refetch(),
        utils.billing.getTokenBalance.invalidate(),
        utils.billing.getCustomerBillingState.invalidate(),
        utils.billing.getMembershipHistory.invalidate(),
      ]);
    },
  });
  const data = query.data;
  if (query.error)
    return (
      <p role="alert">
        {__('Unable to verify your current membership terms.')}
      </p>
    );
  if (!data || !query.isFetchedAfterMount || query.isPlaceholderData)
    return null;
  const blocked = busy || save.isPending || query.isFetching;
  const money = (cents: number) =>
    data.currency.toUpperCase() + ' ' + (cents / 100).toFixed(2);
  const intervalName = (value: string) =>
    value === 'monthly'
      ? __('Monthly')
      : value === 'quarterly'
        ? __('Quarterly')
        : __('Yearly');
  function submit(
    action: 'cancel' | 'resume' | 'change' | 'bonus' | 'discount',
    interval?: 'monthly' | 'quarterly' | 'yearly',
    feedback?: Feedback
  ) {
    if (!data || blocked) return;
    save.mutate({
      action,
      quote: data.quote,
      id: crypto.randomUUID(),
      ...(interval ? { interval } : {}),
      ...(action === 'cancel' && feedback ? { feedback } : {}),
    });
  }
  return (
    <section
      className="card mb-6 space-y-3 p-5"
      aria-label={__('Your membership')}
    >
      <h2 className="font-semibold">{__('Your membership')}</h2>
      {data.simulated && (
        <p>{__('Local simulation only. No payment will be taken.')}</p>
      )}
      {data.failedRenewal ? (
        <div role="status" className="space-y-2">
          <p>
            {data.accessSuspended
              ? __('Renewal failed. Premium access is suspended.')
              : __('Your renewal payment failed.')}
          </p>
          {!data.canceled && data.pendingRetry && (
            <p>
              {__('Next scheduled retry')} ·{' '}
              <time dateTime={data.pendingRetry}>
                {new Date(data.pendingRetry).toLocaleString()}
              </time>
            </p>
          )}
          {!data.canceled && (
            <p>{__('Cancel renewal to stop further attempts.')}</p>
          )}
        </div>
      ) : (
        <p>
          {__('Current period ends')} ·{' '}
          {new Date(data.end).toLocaleDateString()}
        </p>
      )}
      {data.canceled && <p role="status">{__('Automatic renewal is off')}</p>}
      {data.renewable && (
        <p>
          {__('Renewal terms')} · {intervalName(data.nextInterval)} ·{' '}
          {money(data.price)}{' '}
          {data.discounted && __('Discount on next renewal only')}
        </p>
      )}
      <fieldset className="flex flex-wrap gap-2" disabled={blocked}>
        {!data.canceled &&
          (review !== data.quote ? (
            <button
              className="btn btn-secondary"
              onClick={() => setReview(data.quote)}
              type="button"
            >
              {__('Cancel renewal')}
            </button>
          ) : (
            <>
              <CancellationReview
                key={data.quote}
                failed={data.failedRenewal}
                close={() => setReview(null)}
                confirm={(feedback) => submit('cancel', undefined, feedback)}
              />
              {data.renewable && data.bonus && (
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={() => submit('bonus')}
                >
                  {__('Keep renewal and receive tokens')} · {data.bonus}
                </button>
              )}
              {data.renewable && data.discountPrice && (
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={() => submit('discount')}
                >
                  {__('Keep renewal at this next price')} ·{' '}
                  {money(data.discountPrice)}
                </button>
              )}
            </>
          ))}
        {data.canceled &&
          data.renewable &&
          (data.discountPrice ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => submit('discount')}
            >
              {__('Resume with a discount on the next renewal only')} ·{' '}
              {intervalName(data.nextInterval)} · {money(data.discountPrice)}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => submit('resume')}
            >
              {__('Resume renewal')}
            </button>
          ))}
        {data.renewable &&
          review !== data.quote &&
          data.alternatives.map((option) => (
            <button
              type="button"
              className="btn btn-secondary"
              key={option.interval}
              onClick={() => submit('change', option.interval)}
            >
              {data.canceled
                ? __('Resume and switch at renewal')
                : __('Switch at renewal')}{' '}
              · {intervalName(option.interval)} · {money(option.price)}
            </button>
          ))}
      </fieldset>
      {save.error && (
        <p role="alert">
          {__(
            'Could not change your membership. Check the terms before trying again.'
          )}
        </p>
      )}
      {save.isSuccess && <p role="status">{__('Membership choice saved')}</p>}
    </section>
  );
}
