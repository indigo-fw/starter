import { BillingHistory } from '../components/BillingHistory';
import { WalletBalance } from '../components/WalletBalance';
import { WalletHistory } from '../components/WalletHistory';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { TokenBalance } from '@/core/components/TokenBalance';

const state = vi.hoisted(() => ({
  query: vi.fn(),
  refresh: vi.fn(),
  history: vi.fn(),
  checkouts: vi.fn(),
  decisions: vi.fn(),
  connected: vi.fn(),
  connect: vi.fn(),
  channel: vi.fn(),
  stop: vi.fn(),
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
  useAdminTranslations: () => (text: string) => text,
}));
vi.mock('@/core/lib/i18n/IntlClientProvider', () => ({
  usePublicLocale: () => 'en',
}));
vi.mock('@/core/lib/realtime/ws-client', () => ({
  useChannel: state.channel,
  useWebSocket: state.connect,
  subscribeWsState: state.connected,
}));
vi.mock('@/components/Link', () => ({
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    billing: {
      getCheckoutHistory: { useQuery: state.checkouts },
      getMembershipHistory: { useQuery: state.decisions },
      getTokenTransactions: { useQuery: state.history },
      getTokenBalance: { useQuery: state.query },
    },
  },
}));
beforeEach(() => {
  vi.resetAllMocks();
  state.connected.mockReturnValue(state.stop);
  state.query.mockReturnValue({
    isFetchedAfterMount: true,
    data: { orgId: 'owned', balance: 41 },
    refetch: state.refresh,
  });
});
afterEach(cleanup);
it('treats a delayed socket amount only as a refresh signal and cleans up on account change', () => {
  const { rerender, unmount } = render(
    <WalletBalance href="/account/billing" />
  );
  expect(screen.getByText('41')).toBeTruthy();
  expect(state.connect).toHaveBeenCalled();
  const [channel, signal] = state.channel.mock.calls[0] ?? [];
  expect(channel).toBe('org:owned');
  signal({ orgId: 'other', balance: 99 });
  signal({ orgId: 'owned', balance: '100' });
  expect(state.refresh).not.toHaveBeenCalled();
  signal({ orgId: 'owned', balance: 999 });
  expect(state.refresh).toHaveBeenCalledOnce();
  expect(screen.queryByText('999')).toBeNull();
  state.connected.mock.calls[0]?.[0]('connected');
  expect(state.refresh).toHaveBeenCalledTimes(2);
  signal({ orgId: 'other', refreshWallet: true });
  signal({ orgId: 'owned', refreshWallet: 1 });
  expect(state.refresh).toHaveBeenCalledTimes(2);
  signal({ orgId: 'owned', refreshWallet: true });
  expect(state.refresh).toHaveBeenCalledTimes(3);
  state.query.mockReturnValue({
    isFetchedAfterMount: true,
    data: { orgId: 'second', balance: 5 },
    refetch: state.refresh,
  });
  rerender(<WalletBalance href="/account/billing" />);
  expect(state.stop).toHaveBeenCalledOnce();
  expect(screen.getByText('5')).toBeTruthy();
  unmount();
  expect(state.stop).toHaveBeenCalledTimes(2);
});
it('does not expose a cached balance after a failed authorization', () => {
  state.query.mockReturnValue({
    isError: true,
    isFetchedAfterMount: true,
    data: { orgId: 'owned', balance: 41 },
    refetch: state.refresh,
  });
  render(<WalletBalance href="/account/billing" />);
  expect(screen.queryByText('41')).toBeNull();
  expect(screen.getByText('Check balance')).toBeTruthy();
  expect(state.channel.mock.calls.at(-1)?.[0]).toBe('');
});
it('loads only on request, pages with the last displayed id and hides errored results', () => {
  const entries = Array.from({ length: 11 }, (_, i) => ({
    id: String(i),
    amount: -1,
    reason: 'spent',
    createdAt: new Date(),
  }));
  state.history.mockImplementation(({ before }: { before?: string }) => ({
    isFetchedAfterMount: true,
    data: before ? entries.slice(-1) : entries,
    refetch: state.refresh,
  }));
  const { rerender } = render(<WalletHistory account="owned" />);
  expect(state.history).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Show token history'));
  expect(screen.getAllByText('Tokens spent')).toHaveLength(10);
  fireEvent.click(screen.getByText('Older activity'));
  expect(state.history).toHaveBeenLastCalledWith(
    { limit: 11, before: '9', account: 'owned' },
    expect.any(Object)
  );
  expect(screen.getAllByText('Tokens spent')).toHaveLength(1);
  fireEvent.click(screen.getByText('Newer activity'));
  expect(screen.getAllByText('Tokens spent')).toHaveLength(10);
  state.history.mockReturnValue({
    isError: true,
    data: entries,
    refetch: state.refresh,
  });
  rerender(<WalletHistory account="owned" />);
  expect(screen.queryByText('Tokens spent')).toBeNull();
  fireEvent.click(screen.getByText('Refresh'));
  expect(state.refresh).toHaveBeenCalledOnce();
});

it('loads native checkouts on demand, pages privately and suppresses stale account data', () => {
  const first = {
    id: 'a',
    kind: 'token_pack',
    createdAt: new Date(),
    status: 'refunded',
    receipt: { currency: 'usd', amountCents: 910 },
  };
  const second = {
    ...first,
    kind: 'subscription',
    interval: 'quarterly',
    status: 'review',
    receipt: null,
  };
  state.checkouts.mockImplementation(({ before }: { before?: string }) => ({
    isFetchedAfterMount: true,
    data: before
      ? { items: [second], next: null }
      : { items: [first], next: 'a' },
  }));
  const { rerender } = render(<BillingHistory account="owned" />);
  expect(state.checkouts).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Show checkout history'));
  expect(screen.getByText('$9.10')).toBeTruthy();
  expect(screen.getByText('Refund recorded')).toBeTruthy();
  fireEvent.click(screen.getByText('Older checkouts'));
  expect(screen.queryByText('$9.10')).toBeNull();
  expect(screen.getByText('Quarterly membership')).toBeTruthy();
  expect(screen.getByText('Under review')).toBeTruthy();
  fireEvent.click(screen.getByText('Newer checkouts'));
  expect(screen.getByText('$9.10')).toBeTruthy();
  state.checkouts.mockReturnValue({
    isFetchedAfterMount: true,
    isError: true,
    data: { items: [first] },
  });
  rerender(<BillingHistory account="owned" />);
  expect(screen.queryByText('$9.10')).toBeNull();
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByText('Hide checkout history'));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows simulated renewal payments separately from attempted charges, hiding stale results', () => {
  const row = {
    id: 'a',
    action: 'settled',
    interval: 'monthly',
    periodEnd: '2027-01-15T00:00:00Z',
    createdAt: '2026-12-15T00:00:00Z',
    receipt: { amountCents: 500, currency: 'usd' },
    failedAttempts: 0,
  };
  const data = {
    items: [
      row,
      { ...row, id: 'b', action: 'discount', receipt: null, failedAttempts: 3 },
    ],
    next: 'b',
  };
  state.decisions.mockReturnValue({ isFetchedAfterMount: true, data });
  const { rerender } = render(<BillingHistory account="owned" />);
  expect(screen.queryByText('Show membership activity')).toBeNull();
  rerender(<BillingHistory account="owned" membership />);
  expect(state.decisions).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Show membership activity'));
  expect(screen.getByText('Renewal completed')).toBeTruthy();
  expect(screen.getByText('$5.00')).toBeTruthy();
  expect(screen.getByText('Failed renewal attempts · 3')).toBeTruthy();
  fireEvent.click(screen.getByText('Older changes'));
  expect(state.decisions).toHaveBeenLastCalledWith(
    { account: 'owned', before: 'b' },
    expect.any(Object)
  );
  state.decisions.mockReturnValue({
    isFetchedAfterMount: true,
    data,
    isError: true,
  });
  rerender(<BillingHistory account="owned" membership />);
  expect(screen.queryByText('$5.00')).toBeNull();
  expect(screen.getByRole('alert')).toBeTruthy();
  rerender(<BillingHistory account="different" membership />);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps checkout and membership rows independent on permission loss and closes both after switching accounts', () => {
  const row = {
    id: 'a',
    kind: 'token_pack',
    createdAt: '2026-03-04T20:50:00Z',
    status: 'completed',
    action: 'settled',
    interval: 'monthly',
    periodEnd: '2026-04-04T20:50:00Z',
    failedAttempts: 0,
    receipt: { currency: 'usd', amountCents: 999 },
  };
  const result = {
    isFetchedAfterMount: true,
    data: { items: [row], next: null },
  };
  state.checkouts.mockReturnValue(result);
  state.decisions.mockReturnValue(result);
  const view = render(<BillingHistory membership account="owned" />);
  fireEvent.click(screen.getByText('Show checkout history'));
  fireEvent.click(screen.getByText('Show membership activity'));
  expect(screen.getAllByText('$9.99')).toHaveLength(2);
  view.rerender(<BillingHistory account="owned" />);
  expect(screen.queryByText('Renewal completed')).toBeNull();
  expect(screen.getByText('Checkout completed')).toBeTruthy();
  view.rerender(<BillingHistory membership account="owned" />);
  fireEvent.click(screen.getByText('Show membership activity'));
  state.checkouts.mockReturnValue({ ...result, isError: true });
  state.decisions.mockReturnValue({ ...result, isError: true });
  view.rerender(<BillingHistory membership account="owned" />);
  expect(screen.queryByText('$9.99')).toBeNull();
  expect(screen.getAllByRole('alert')).toHaveLength(2);
  state.checkouts.mockClear().mockReturnValue(result);
  state.decisions.mockClear().mockReturnValue(result);
  view.rerender(<BillingHistory membership account="other" />);
  expect(screen.queryByText('$9.99')).toBeNull();
  expect(screen.getByText('Show checkout history')).toBeTruthy();
  expect(screen.getByText('Show membership activity')).toBeTruthy();
  expect(state.checkouts).not.toHaveBeenCalled();
  expect(state.decisions).not.toHaveBeenCalled();
});

it('closes the wallet instead of requesting the previous account cursor for a new account', () => {
  state.history.mockReturnValue({
    isFetchedAfterMount: true,
    data: Array.from({ length: 11 }, (_, i) => ({
      id: String(i),
      amount: 12,
      createdAt: '2026-03-04T20:50:00Z',
      reason: 'spent',
    })),
  });
  const view = render(<WalletHistory account="first" />);
  fireEvent.click(screen.getByText('Show token history'));
  fireEvent.click(screen.getByText('Older activity'));
  state.history.mockClear();
  view.rerender(<WalletHistory account="second" />);
  expect(state.history).not.toHaveBeenCalled();
  expect(screen.getByText('Show token history')).toBeTruthy();
  expect(screen.queryByText('Tokens spent')).toBeNull();
});

it.each(['public', 'admin'])(
  'keeps %s wallet totals private until a fresh read and treats socket amounts as hints only',
  (kind) => {
    const draw = () => (
      <div>
        {kind === 'public' ? (
          <WalletBalance href="/account/billing" />
        ) : (
          <TokenBalance />
        )}
      </div>
    );
    const cached = {
      data: { orgId: 'owned', balance: 41 },
      refetch: state.refresh,
    };
    state.query.mockReturnValue({ ...cached, isFetchedAfterMount: false });
    const view = render(draw());
    expect(screen.queryByText('41')).toBeNull();
    expect(state.channel.mock.calls.at(-1)?.[0]).toBe('');
    state.query.mockReturnValue({ ...cached, isFetchedAfterMount: true });
    view.rerender(draw());
    expect(screen.getByText('41')).toBeTruthy();
    const signal = state.channel.mock.calls.at(-1)?.[1];
    signal({ orgId: 'other', balance: 999 });
    expect(state.refresh).not.toHaveBeenCalled();
    signal({ orgId: 'owned', balance: 999 });
    expect(state.refresh).toHaveBeenCalledOnce();
    expect(screen.queryByText('999')).toBeNull();
    state.query.mockReturnValue({
      ...cached,
      isFetchedAfterMount: true,
      isError: true,
    });
    view.rerender(draw());
    expect(screen.queryByText('41')).toBeNull();
    expect(state.channel.mock.calls.at(-1)?.[0]).toBe('');
  }
);
