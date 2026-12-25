'use client';

import { useLayoutEffect, useRef, useState } from 'react';

import type { ExistingMembershipState } from '../types/finite-access';
import { ExistingCancellationState } from '../types/finite-access';

import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

interface NoticeProps {
  account: string;
  browserId: string | null;
  membership: ExistingMembershipState;
  canManage: boolean;
  onRefresh: () => void | Promise<void>;
}
export function ExistingBillingNotice(props: NoticeProps) {
  return (
    <ScopedNotice
      key={JSON.stringify([props.account, props.browserId])}
      {...props}
    />
  );
}
function ScopedNotice({
  account,
  browserId,
  membership,
  canManage,
  onRefresh,
}: NoticeProps) {
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const __ = useBlankTranslations(),
    [unavailable, setUnavailable] = useState(false),
    [requestId, setRequestId] = useState<string | null>(null),
    cancel = trpc.billing.cancelExistingMembership.useMutation({
      retry: false,
      networkMode: 'always',
      onSettled: () => {
        if (active.current) return onRefresh();
      },
    });
  const state =
    membership.cancellation.state === ExistingCancellationState.CONFIRMED
      ? membership.cancellation.state
      : (cancel.data?.state ?? membership.cancellation.state);
  return (
    <section
      role="status"
      className="mb-6 rounded-lg border border-(--border-primary) p-6"
    >
      <h2 className="font-semibold">
        {membership.collectedElsewhere
          ? __('Your membership is already paid for')
          : __('Existing billing is being protected')}
      </h2>
      <p>
        {!membership.collectedElsewhere
          ? __(
              'New subscription payments are unavailable until your existing billing agreement has been reconciled. Your token balance is separate.'
            )
          : membership.access
            ? __(
                'Your existing membership works here and renews where you bought it. You cannot start a second one, so you are never charged twice. Token packs are available as usual.'
              )
            : __(
                'The payment for your existing membership failed and is still being retried. Access returns when it succeeds. You cannot start a second membership meanwhile, so you are never charged twice.'
              )}
      </p>
      {membership.collectedElsewhere && (
        <p>
          {__(
            'To cancel or change it, use the account where you bought it or contact support.'
          )}
        </p>
      )}
      {state === ExistingCancellationState.CONFIRMED ? (
        <p>
          {__(
            'Your existing automatic renewal is canceled. Billing transfer may still require review.'
          )}
        </p>
      ) : (
        <>
          {[
            ExistingCancellationState.REQUESTED,
            ExistingCancellationState.PENDING,
          ].some((value) => value === state) && (
            <p>
              {__(
                'Cancellation is awaiting confirmation. Retrying checks the same request.'
              )}
            </p>
          )}
          {state === ExistingCancellationState.REVIEW &&
            !cancel.error &&
            !unavailable && (
              <p>
                {__('Your existing billing agreement needs support review.')}
              </p>
            )}
          {account &&
            browserId &&
            canManage &&
            membership.cancellation.available && (
              <button
                type="button"
                className="mt-3 underline"
                disabled={cancel.isPending}
                onClick={() => {
                  let id: string;
                  try {
                    id = requestId ?? crypto.randomUUID();
                  } catch {
                    setUnavailable(true);
                    return;
                  }
                  setUnavailable(false);
                  setRequestId(id);
                  cancel.mutate({ account, browserId, requestId: id });
                }}
              >
                {cancel.isPending
                  ? __('Checking cancellation...')
                  : __('Cancel existing automatic renewal')}
              </button>
            )}
        </>
      )}
      {(cancel.error || unavailable) &&
        state !== ExistingCancellationState.CONFIRMED && (
          <p role="alert">
            {__('Your existing billing agreement needs support review.')}
          </p>
        )}
    </section>
  );
}
