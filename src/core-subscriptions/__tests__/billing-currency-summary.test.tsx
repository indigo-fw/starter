import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { RecentTransactionsTable } from '@/app/dashboard/(panel)/settings/billing/components/RecentTransactionsTable';
import { RevenueChart } from '@/app/dashboard/(panel)/settings/billing/components/RevenueChart';
import { SubscriptionSummary } from '@/app/dashboard/(panel)/settings/billing/components/SubscriptionSummary';
import { TransactionStatus } from '@/core-payments/types/payment';

const history = vi.hoisted(() => vi.fn());
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (key: string) => key,
}));
vi.mock('@/core/lib/i18n/IntlClientProvider', () => ({
  usePublicLocale: () => 'en-US',
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: { billing: { revenueOverTime: { useQuery: history } } },
}));
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) =>
    children,
  AreaChart: ({ data }: { data: { revenue: number; date: string }[] }) => (
    <p>{data.map((row) => row.date + ' ' + row.revenue).join(' / ')}</p>
  ),
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
  CartesianGrid: () => null,
  Legend: () => null,
}));
afterEach(() => {
  cleanup();
  history.mockReset();
});
it('renders monthly estimates and successful payments with explicit currency codes', () => {
  render(
    <SubscriptionSummary
      isLoading={false}
      data={{
        totalActive: 3,
        trialing: 0,
        planDistribution: [],
        churn: {
          canceled30d: 0,
          pastDue: 0,
          unpaid: 0,
          totalEver: 3,
          churnRate: 33.33,
        },
        mrrByCurrency: [
          { currency: 'usd', cents: 1000 },
          { currency: 'eur', cents: 1125 },
        ],
        revenueByCurrency: [
          { currency: 'usd', cents: 2400 },
          { currency: 'eur', cents: 999 },
        ],
      }}
    />
  );
  for (const value of ['USD 10.00', 'EUR 11.25', 'USD 24.00', 'EUR 9.99'])
    expect(screen.getByText(value)).toBeTruthy();
  expect(screen.queryByText(/\$/)).toBeNull();
  expect(screen.queryByText(/Churn Rate|33\.33%|Unpaid \(lost\)/)).toBeNull();
  expect(screen.getByText('Canceled · Updated (Last 30 days)')).toBeTruthy();
});
it('never joins different currencies into one chart and hides cached values after a failed refresh', () => {
  const data = [
    { date: '2026-01-01', currency: 'eur', revenue: 999, count: 1 },
    { date: '2026-01-01', currency: 'usd', revenue: 2200, count: 3 },
  ];
  history.mockReturnValue({ data });
  const page = render(<RevenueChart />);
  expect(screen.getByText('Jan 1, 2026 9.99')).toBeTruthy();
  expect(screen.queryByText(/2026 22/)).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: 'Payment currency' }), {
    target: { value: 'usd' },
  });
  expect(screen.getByText('Jan 1, 2026 22')).toBeTruthy();
  expect(screen.queryByText(/9\.99/)).toBeNull();
  history.mockReturnValue({ data, isError: true });
  page.rerender(<RevenueChart />);
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByText(/2026 22/)).toBeNull();
});

it('contains wide payment rows in a keyboard reachable region and refuses unknown amount scales', () => {
  const row = {
    id: 'one',
    organizationId: 'org',
    orgName: 'Local',
    amountCents: 155,
    currency: 'eur',
    providerId: 'synthetic',
    planId: null,
    interval: null,
    status: TransactionStatus.SUCCESSFUL,
    createdAt: new Date(),
  };
  render(
    <RecentTransactionsTable
      isLoading={false}
      transactions={[
        row,
        { ...row, id: 'two', currency: 'JPY' },
        { ...row, id: 'three', currency: '!' },
      ]}
    />
  );
  const region = screen.getByRole('region', { name: 'Recent Transactions' });
  expect(region.tabIndex).toBe(0);
  expect(region.contains(screen.getByRole('table'))).toBe(true);
  expect(screen.getByText('EUR 1.55')).toBeTruthy();
  expect(screen.getAllByText('Amount unavailable')).toHaveLength(2);
});
