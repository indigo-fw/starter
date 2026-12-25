'use client';

import { useAdminTranslations } from '@/lib/translations';
import { cn } from '@/lib/utils';

interface SubscriptionSummaryProps {
  data:
    | {
        totalActive: number;
        mrrByCurrency: CurrencyAmount[];
        trialing: number;
        planDistribution: { planId: string; count: number }[];
        churn: {
          canceled30d: number;
          pastDue: number;
          unpaid: number;
          totalEver: number;
          churnRate: number;
        };
        revenueByCurrency: CurrencyAmount[];
      }
    | undefined;
  isLoading: boolean;
}

type CurrencyAmount = { currency: string; cents: number };
function Amounts({ values }: { values: CurrencyAmount[] }) {
  return (
    <div className="mt-1 space-y-1 text-lg font-semibold [overflow-wrap:anywhere] tabular-nums">
      {values.length === 0
        ? '0'
        : values.map(({ currency, cents }) => (
            <div key={currency}>
              <bdi>
                {currency.toUpperCase()}{' '}
                {(cents / 100).toLocaleString('en-US', {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </bdi>
            </div>
          ))}
    </div>
  );
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function Skeleton({ className }: { className?: string }) {
  return (
    <div className={cn('animate-pulse rounded bg-current/10', className)} />
  );
}

export function SubscriptionSummary({
  data,
  isLoading,
}: SubscriptionSummaryProps) {
  const __ = useAdminTranslations();
  if (!data && !isLoading)
    return <p role="alert">{__('Billing summary unavailable.')}</p>;

  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm text-(--text-secondary)">
        {__(
          'Plan estimates use current catalogue prices. Payment totals use creation dates in UTC and exclude refunds recorded outside the app.'
        )}
      </p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="card p-4">
          <div className="text-sm opacity-70">{__('Active Subscriptions')}</div>
          {isLoading ? (
            <Skeleton className="mt-2 h-7 w-16" />
          ) : (
            <div className="mt-1 flex items-center gap-2">
              <span className="stat-value text-2xl">
                {data?.totalActive ?? 0}
              </span>
              <span className="badge badge-published">{__('Active')}</span>
            </div>
          )}
        </div>

        <div className="card p-4">
          <div className="text-sm opacity-70">
            {__('Monthly plan value estimate')}
          </div>
          {isLoading ? (
            <Skeleton className="mt-2 h-7 w-24" />
          ) : (
            <Amounts values={data?.mrrByCurrency ?? []} />
          )}
        </div>

        <div className="card p-4">
          <div className="text-sm opacity-70">{__('Successful payments')}</div>
          {isLoading ? (
            <Skeleton className="mt-2 h-7 w-24" />
          ) : (
            <Amounts values={data?.revenueByCurrency ?? []} />
          )}
        </div>

        <div className="card p-4">
          <div className="text-sm opacity-70">{__('Trialing')}</div>
          {isLoading ? (
            <Skeleton className="mt-2 h-7 w-16" />
          ) : (
            <div className="mt-1 flex items-center gap-2">
              <span className="stat-value text-2xl">{data?.trialing ?? 0}</span>
              <span className="badge badge-draft">{__('Trial')}</span>
            </div>
          )}
        </div>
      </div>

      {/* Plan Distribution */}
      <div className="card p-4">
        <div className="mb-3 text-sm font-semibold tracking-wide text-(--text-secondary) uppercase">
          {__('Plan Distribution')}
        </div>
        {isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-5 w-full" />
            <Skeleton className="h-5 w-3/4" />
          </div>
        ) : (
          <div className="stat-grid">
            {(data?.planDistribution ?? []).map((plan) => (
              <div key={plan.planId} className="stat-row">
                <span className="stat-label">{capitalize(plan.planId)}</span>
                <span className="stat-value">{plan.count}</span>
              </div>
            ))}
            {(!data?.planDistribution ||
              data.planDistribution.length === 0) && (
              <div className="opacity-50">{__('No subscriptions yet')}</div>
            )}
          </div>
        )}
      </div>

      {/* Churn Metrics */}
      <div className="card p-4">
        <div className="mb-3 text-sm font-semibold tracking-wide text-(--text-secondary) uppercase">
          {__('Subscription')} · {__('Status')}
        </div>
        {isLoading ? (
          <div className="flex flex-col gap-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-5 w-full" />
            ))}
          </div>
        ) : (
          <div className="stat-grid">
            <div className="stat-row">
              <span className="stat-label">
                {__('Canceled')} · {__('Updated')} ({__('Last')} 30 {__('days')}
                )
              </span>
              <span className="stat-value">{data?.churn.canceled30d ?? 0}</span>
            </div>
            <div className="stat-row">
              <span className="stat-label">{__('Past Due (at risk)')}</span>
              <span className="stat-value">{data?.churn.pastDue ?? 0}</span>
            </div>
            <div className="stat-row">
              <span className="stat-label">{__('Unpaid')}</span>
              <span className="stat-value">{data?.churn.unpaid ?? 0}</span>
            </div>
            <div className="stat-row">
              <span className="stat-label">
                {__('Total')} · {__('All time')}
              </span>
              <span className="stat-value">{data?.churn.totalEver ?? 0}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
