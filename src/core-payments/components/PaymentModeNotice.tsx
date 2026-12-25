'use client';

import type { PaymentNotice } from '../lib/payment-mode';
import { FlaskConical, TriangleAlert } from 'lucide-react';

import { useBlankTranslations } from '@/lib/translations';

/** Nobody may take a test payment for a real one, or the other way round. */
export function PaymentModeNotice({
  notice,
}: {
  notice: PaymentNotice | null | undefined;
}) {
  const __ = useBlankTranslations();
  if (!notice) return null;
  const test = notice.kind === 'test';
  const Icon = test ? FlaskConical : TriangleAlert;
  return (
    <p
      role="status"
      data-payment-mode={notice.kind}
      className="mb-6 flex items-start gap-2 rounded-lg border border-amber-500/60 bg-amber-500/10 p-3 text-left font-semibold"
    >
      <Icon size={20} aria-hidden className="mt-0.5 shrink-0" />
      <span>
        {test
          ? __(
              'Test mode. No real money is charged, and real cards do not work.'
            )
          : __('Payments are switched off at the moment.')}
        {notice.reason && (
          <span className="block font-normal">{notice.reason}</span>
        )}
      </span>
    </p>
  );
}
