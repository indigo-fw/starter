'use client';

import { useState } from 'react';

import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

interface RevenueChartProps {
  from?: string;
  to?: string;
}

const BRAND = '#e54580';
const ACCENT = '#a855f7';
const GRID = 'rgba(100, 100, 100, 0.15)';

interface TooltipPayloadEntry {
  dataKey: string;
  value: number;
  color: string;
}

function CustomTooltip({
  active,
  payload,
  label,
  currency,
}: {
  currency: string;
  active?: boolean;
  payload?: TooltipPayloadEntry[];
  label?: string;
}) {
  const __ = useAdminTranslations();
  if (!active || !payload?.length) return null;
  return (
    <div className="card" style={{ padding: '8px 12px', fontSize: '0.85rem' }}>
      <p style={{ marginBottom: 4, fontWeight: 600 }}>{label}</p>
      {payload.map((entry) => (
        <p key={entry.dataKey} style={{ color: entry.color, margin: 0 }}>
          {entry.dataKey === 'revenue'
            ? `${__('Successful payments')} ${currency.toUpperCase()} ${Number(entry.value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            : `${__('Transactions')}: ${entry.value}`}
        </p>
      ))}
    </div>
  );
}

function formatDate(dateStr: string, locale?: string) {
  const d = new Date(dateStr);
  return d.toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function RevenueChart({ from, to }: RevenueChartProps) {
  const __ = useAdminTranslations();
  const locale = usePublicLocale();
  const [chosen, setChosen] = useState('');
  const { data, isLoading, isError } = trpc.billing.revenueOverTime.useQuery(
    { from, to },
    {
      retry: false,
      refetchOnWindowFocus: true,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
    }
  );

  if (isError)
    return (
      <p role="alert">
        {__('Payment history unavailable. Try a shorter date range.')}
      </p>
    );
  if (isLoading) {
    return (
      <div className="card">
        <div className="widget-header">
          <h3>{__('Successful payments by day')}</h3>
        </div>
        <div
          className={cn('animate-pulse')}
          style={{
            height: 400,
            background: 'rgba(128, 128, 128, 0.08)',
            borderRadius: 8,
          }}
        />
      </div>
    );
  }

  const currencies = Array.from(new Set(data?.map((row) => row.currency)));
  const currency = currencies.includes(chosen) ? chosen : (currencies[0] ?? '');
  const chartData =
    data
      ?.filter((d) => d.currency === currency)
      .map((d) => ({
        date: formatDate(d.date, locale),
        revenue: d.revenue / 100,
        count: d.count,
      })) ?? [];

  return (
    <div className="card">
      <div className="widget-header">
        <h3>{__('Successful payments by day')}</h3>
      </div>
      {currency && (
        <label className="flex items-center gap-2 p-3">
          {__('Payment currency')}
          <select
            className="filter-select"
            value={currency}
            onChange={(event) => setChosen(event.target.value)}
          >
            {currencies.map((code) => (
              <option key={code} value={code}>
                {code.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
      )}
      {chartData.length === 0 ? (
        <div
          className="empty-state"
          style={{
            height: 400,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <p>{__('No revenue data for this period.')}</p>
        </div>
      ) : (
        <div style={{ height: 400, padding: '16px 0' }}>
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart
              key={currency}
              data={chartData}
              margin={{ top: 8, right: 8, left: 8, bottom: 0 }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke={GRID} />
              <XAxis
                dataKey="date"
                tick={{ fontSize: 12, fill: 'var(--text-secondary)' }}
              />
              <YAxis
                yAxisId="left"
                tickFormatter={(v: number) =>
                  v.toLocaleString(locale, { maximumFractionDigits: 2 })
                }
                tick={{ fontSize: 12, fill: 'var(--text-secondary)' }}
              />
              <YAxis
                yAxisId="right"
                orientation="right"
                tick={{ fontSize: 12, fill: 'var(--text-secondary)' }}
              />
              <Tooltip content={<CustomTooltip currency={currency} />} />
              <Legend />
              <Area
                yAxisId="left"
                type="linear"
                isAnimationActive={false}
                dataKey="revenue"
                name={
                  __('Successful payments') +
                  ' (' +
                  currency.toUpperCase() +
                  ')'
                }
                stroke={BRAND}
                fill={BRAND}
                fillOpacity={0.12}
                strokeWidth={2}
              />
              <Area
                yAxisId="right"
                type="linear"
                isAnimationActive={false}
                dataKey="count"
                name={__('Transactions')}
                stroke={ACCENT}
                fill={ACCENT}
                fillOpacity={0.08}
                strokeWidth={2}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
