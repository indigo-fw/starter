'use client';
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { ChurnedSubscriptionsTable } from './components/ChurnedSubscriptionsTable';
import { DiscountCodesTable } from './components/DiscountCodesTable';
import { RecentTransactionsTable } from './components/RecentTransactionsTable';
import { RevenueChart } from './components/RevenueChart';
import { StaffWallet } from './components/StaffWallet';
import { SubscriptionSummary } from './components/SubscriptionSummary';
import { SubscriptionsTable } from './components/SubscriptionsTable';
import { useRouter, useSearchParams } from 'next/navigation';

import { BillerStatus } from '@/core-subscriptions/components/BillerStatus';
import { CheckoutReviewPanel } from '@/core-subscriptions/components/CheckoutReviewPanel';
import { PAGE_WIDGETS } from '@/generated/module-page-widgets';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

// ─── Date helpers (pure — no mutation) ──────────────────────────────────────

const DATE_PRESETS = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: '180 days', days: 180 },
  { label: '1 year', days: 365 },
  { label: 'All time', days: 0 },
] as const;

const STATUS_OPTIONS = [
  { value: '', label: 'All Statuses' },
  { value: 'active', label: 'Active' },
  { value: 'ending', label: 'Canceled, still running' },
  { value: 'trialing', label: 'Trialing' },
  { value: 'past_due', label: 'Past Due' },
  { value: 'canceled', label: 'Canceled' },
  { value: 'unpaid', label: 'Unpaid' },
] as const;

function toISOStart(dateStr: string): string {
  const d = new Date(dateStr);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

function toISOEnd(dateStr: string): string {
  return dateStr + 'T23:59:59.999999Z';
}

function daysAgoISO(days: number): string {
  const d = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

function nowISO(): string {
  return toISOEnd(new Date().toISOString().slice(0, 10));
}

// ─── Suspense wrapper ───────────────────────────────────────────────────────

export default function BillingDashboardPage() {
  const __ = useAdminTranslations();
  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <h1 className="text-2xl font-bold text-(--text-primary)">
            {__('Subscriptions')}
          </h1>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner">
          <Suspense
            fallback={
              <div className="text-(--text-muted)">{__('Loading...')}</div>
            }
          >
            <BillingDashboardContent />
          </Suspense>
        </div>
      </main>
    </>
  );
}

// ─── Dashboard content ──────────────────────────────────────────────────────

function BillingDashboardContent() {
  const __ = useAdminTranslations();
  const router = useRouter();
  const searchParams = useSearchParams();

  // ─── Sticky filter bar ──────────────────────────────────────────────────
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [isStuck, setIsStuck] = useState(false);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry) setIsStuck(!entry.isIntersecting);
      },
      { threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, []);

  // ─── URL-persisted filters ──────────────────────────────────────────────
  const requested = Number(searchParams.get('days') ?? 30);
  const initialPreset =
    requested === -1 || DATE_PRESETS.some((p) => p.days === requested)
      ? requested
      : 30;
  const parseDay = (value: string | null) =>
    value &&
    !value.startsWith('0000-') &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
      ? value
      : '';
  const initialPlan = searchParams.get('plan') ?? '';
  const initialStatus = searchParams.get('status') ?? '';
  const initialCustomFrom = parseDay(searchParams.get('from'));
  const initialCustomTo = parseDay(searchParams.get('to'));

  const [preset, setPreset] = useState(
    initialPreset === -1 ? -1 : initialPreset
  );
  const [planFilter, setPlanFilter] = useState(initialPlan);
  const [statusFilter, setStatusFilter] = useState(initialStatus);
  const [customFrom, setCustomFrom] = useState(initialCustomFrom);
  const [customTo, setCustomTo] = useState(initialCustomTo);
  const isCustom = preset === -1;

  // Persist filters to URL
  const syncURL = useCallback(() => {
    const params = new URLSearchParams();
    if (preset !== 30) params.set('days', String(preset));
    if (planFilter) params.set('plan', planFilter);
    if (statusFilter) params.set('status', statusFilter);
    if (isCustom && customFrom) params.set('from', customFrom);
    if (isCustom && customTo) params.set('to', customTo);
    const qs = params.toString();
    router.replace(`?${qs}`, { scroll: false });
  }, [
    preset,
    planFilter,
    statusFilter,
    customFrom,
    customTo,
    isCustom,
    router,
  ]);

  useEffect(() => {
    syncURL();
  }, [syncURL]);

  // ─── Compute date range ─────────────────────────────────────────────────
  const { from, to } = useMemo(() => {
    if (isCustom) {
      return {
        from: customFrom ? toISOStart(customFrom) : undefined,
        to: customTo ? toISOEnd(customTo) : undefined,
      };
    }
    if (preset === 0) return { from: undefined, to: undefined };
    return { from: daysAgoISO(preset), to: nowISO() };
  }, [preset, customFrom, customTo, isCustom]);

  const invalidRange = Boolean(from && to && from > to);
  // ─── Data ───────────────────────────────────────────────────────────────
  const plans = trpc.billing.getPlans.useQuery();
  const {
    data: cachedStats,
    isError,
    isLoading: statsLoading,
  } = trpc.billing.getStats.useQuery(
    { from, to },
    {
      enabled: !invalidRange,
      retry: false,
      refetchOnWindowFocus: true,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
    }
  );
  const stats = isError || invalidRange ? undefined : cachedStats;
  const planIds = Array.from(
    new Set([
      ...(plans.data ?? []).map((plan) => plan.id),
      ...(stats?.planDistribution ?? []).map((plan) => plan.planId),
      ...(planFilter ? [planFilter] : []),
    ])
  ).sort();

  return (
    <div className="mx-auto max-w-320">
      {/* Subtitle */}
      <p className="mb-6 text-sm text-(--text-secondary)">
        {__(
          'Review recorded payments and manage subscriptions. Plan and status filters apply to the subscription table.'
        )}
      </p>

      {/* Sentinel for sticky detection */}
      <div ref={sentinelRef} className="h-0" />

      {/* ─── Sticky filter bar ─────────────────────────────────────────── */}
      <div
        className={cn(
          'sticky top-0 z-50 -mx-6 flex flex-wrap items-center gap-3 px-6 py-3',
          'transition-[background-color,border-color,box-shadow] duration-200',
          isStuck
            ? 'border-b border-b-(--border-primary) bg-(--surface-primary) shadow-sm'
            : 'border-b border-transparent'
        )}
      >
        {/* Date preset */}
        <select
          aria-label={__('Date range (UTC)')}
          value={preset}
          onChange={(e) => setPreset(Number(e.target.value))}
          className="filter-select"
        >
          {DATE_PRESETS.map((p) => (
            <option key={p.days} value={p.days}>
              {__(p.label)}
            </option>
          ))}
          <option value={-1}>{__('Custom range')}</option>
        </select>

        {/* Custom date inputs */}
        {isCustom && (
          <>
            <label className="text-sm text-(--text-secondary)">
              {__('From')}
            </label>
            <input
              type="date"
              aria-label={__('From')}
              max={customTo || undefined}
              value={customFrom}
              onChange={(e) => setCustomFrom(parseDay(e.target.value))}
              className="filter-select"
            />
            <label className="text-sm text-(--text-secondary)">
              {__('To')}
            </label>
            <input
              type="date"
              aria-label={__('To')}
              min={customFrom || undefined}
              value={customTo}
              onChange={(e) => setCustomTo(parseDay(e.target.value))}
              className="filter-select"
            />
          </>
        )}

        {/* Plan filter */}
        <select
          aria-label={__('Plan')}
          value={planFilter}
          onChange={(e) => setPlanFilter(e.target.value)}
          className="filter-select"
        >
          <option value="">{__('All Plans')}</option>
          {planIds.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>

        {/* Status filter */}
        <select
          aria-label={__('Status')}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="filter-select"
        >
          {STATUS_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {__(o.label)}
            </option>
          ))}
        </select>

        <div className="flex-1" />

        {/* Active range label */}
        {!isCustom && preset > 0 && (
          <span className="text-xs text-(--text-muted)">
            {__('Last')} {preset} {__('days')}
          </span>
        )}
        {!isCustom && preset === 0 && (
          <span className="text-xs text-(--text-muted)">{__('All time')}</span>
        )}
      </div>

      {invalidRange ? (
        <p role="alert" className="mt-6">
          {__('Date range (UTC)')} · {__('From')} ≤ {__('To')}
        </p>
      ) : (
        <>
          {/* ─── Payment mode ──────────────────────────────────────────────── */}
          <BillerStatus payments={stats?.payments} />

          {/* ─── Summary KPIs ──────────────────────────────────────────────── */}
          <div className="mt-6">
            <SubscriptionSummary data={stats} isLoading={statsLoading} />
          </div>

          {/* ─── Revenue chart ─────────────────────────────────────────────── */}
          <div className="mt-6">
            <RevenueChart from={from} to={to} />
          </div>

          <div className="mt-6">
            <CheckoutReviewPanel />
          </div>

          {/* ─── Recent transactions ───────────────────────────────────────── */}
          <div className="mt-6">
            <RecentTransactionsTable
              transactions={stats?.recentTransactions}
              isLoading={statsLoading}
            />
          </div>

          {/* ─── Active subscriptions ──────────────────────────────────────── */}
          <div className="mt-6">
            <SubscriptionsTable
              from={from}
              to={to}
              planFilter={planFilter}
              statusFilter={statusFilter}
            />
          </div>

          {/* ─── Churned subscriptions ─────────────────────────────────────── */}
          <div className="mt-6">
            <ChurnedSubscriptionsTable from={from} to={to} />
          </div>
        </>
      )}
      {/* ─── Discount codes ────────────────────────────────────────────── */}
      <div className="mt-6">
        <DiscountCodesTable />
      </div>
      <div className="mt-6">
        <StaffWallet />
      </div>

      {/* ─── Module widgets (e.g. affiliates overview) ─────────────────── */}
      {(PAGE_WIDGETS.billing ?? []).map((Widget, i) => (
        <div key={i} className="mt-6 mb-8">
          <Widget />
        </div>
      ))}
    </div>
  );
}
