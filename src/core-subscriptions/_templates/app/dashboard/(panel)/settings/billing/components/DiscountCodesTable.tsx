'use client';

import { DiscountTerms } from './DiscountTerms';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';

import { adminPanel } from '@/config/routes';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

const TYPE_LABELS: Record<string, string> = {
  percentage: 'Percentage',
  fixed_price: 'Fixed Price',
  trial: 'Trial',
  free_trial: 'Free Trial',
};

export function DiscountCodesTable() {
  const __ = useAdminTranslations();
  const {
    data: codes,
    isError,
    isLoading,
  } = trpc.billing.listDiscountCodes.useQuery(undefined, {
    retry: false,
    refetchOnWindowFocus: true,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
  });

  if (isError)
    return <p role="alert">{__('Could not load discount codes.')}</p>;
  if (isLoading) {
    return (
      <div className="card flex items-center justify-center p-8">
        <Loader2 className="h-6 w-6 animate-spin text-[var(--text-tertiary)]" />
      </div>
    );
  }

  return (
    <div className="card min-w-0">
      <div className="widget-header">
        <h3>{__('Discount Codes')}</h3>
        <Link
          href={adminPanel.settingsDiscountCodes}
          className="btn btn-sm btn-secondary"
        >
          {__('Manage')}
        </Link>
      </div>

      {!codes?.length ? (
        <div className="empty-state">{__('No discount codes yet.')}</div>
      ) : (
        <div
          className="overflow-x-auto"
          role="region"
          aria-label={__('Discount Codes')}
          tabIndex={0}
        >
          <table className="w-full">
            <thead className="table-thead">
              <tr>
                <th className="table-th">{__('Code')}</th>
                <th className="table-th">{__('Type')}</th>
                <th className="table-th">{__('Value')}</th>
                <th className="table-th">{__('Usage')}</th>
                <th className="table-th">{__('Status')}</th>
              </tr>
            </thead>
            <tbody>
              {codes.map((code) => (
                <tr key={code.id} className="table-tr">
                  <td className="table-td font-mono font-semibold">
                    {code.code}
                  </td>
                  <td className="table-td">
                    {code.scoped
                      ? __('Plan-specific terms')
                      : __(TYPE_LABELS[code.discountType] ?? code.discountType)}
                  </td>
                  <td className="table-td">
                    <DiscountTerms summary={code.terms} />
                  </td>
                  <td className="table-td">
                    <UsageBar
                      currentUses={code.currentUses}
                      maxUses={code.maxUses}
                    />
                  </td>
                  <td className="table-td">
                    <span
                      className={cn(
                        'badge',
                        code.isActive ? 'badge-published' : 'badge-draft'
                      )}
                    >
                      {code.isActive ? __('Active') : __('Inactive')}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function UsageBar({
  currentUses,
  maxUses,
}: {
  currentUses: number;
  maxUses: number | null;
}) {
  const __ = useAdminTranslations();

  if (maxUses == null) {
    return (
      <span className="text-sm">
        {currentUses}{' '}
        <span className="text-[var(--text-tertiary)]">/ {__('unlimited')}</span>
      </span>
    );
  }

  const pct = maxUses > 0 ? Math.min((currentUses / maxUses) * 100, 100) : 0;

  return (
    <div className="flex items-center gap-2">
      <div className="h-2 w-20 rounded-full bg-[var(--surface-inset)]">
        <div
          className="h-full rounded-full bg-[var(--brand)]"
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="text-sm tabular-nums">
        {currentUses} / {maxUses}
      </span>
    </div>
  );
}
