'use client';

import { useAdminTranslations } from '@/lib/translations';

interface Props {
  payments:
    | {
        mode: 'test' | 'live';
        primaryBiller: boolean;
        refusal: string | null;
      }
    | undefined;
}

/** What this installation may do with money. Silent when everything is live. */
export function BillerStatus({ payments }: Props) {
  const __ = useAdminTranslations();
  if (
    !payments ||
    (payments.mode === 'live' && payments.primaryBiller && !payments.refusal)
  )
    return null;
  return (
    <div
      role="status"
      data-payment-mode={payments.mode}
      className="mt-6 rounded-lg border border-amber-500/60 bg-amber-500/10 p-4"
    >
      {payments.mode === 'test' && (
        <p className="font-semibold">
          {__(
            'Payments run in test mode. Test payments are marked and are not part of the revenue below.'
          )}
        </p>
      )}
      {payments.refusal && (
        <p>
          {__('No payment can start here:')} {payments.refusal}
        </p>
      )}
      {!payments.primaryBiller && (
        <p>
          {__(
            'This installation is not the primary biller. It does not renew, retry or reconcile payments.'
          )}
        </p>
      )}
    </div>
  );
}
