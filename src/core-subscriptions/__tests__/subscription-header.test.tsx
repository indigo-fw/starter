import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SubscribeOrTokens } from '@/components/public/SubscribeOrTokens';

const state = vi.hoisted(() => ({
  loggedIn: true,
  sessionFailure: false,
  mode: 'subscription-tokens',
  subscription: null as { id: string; status: string } | null,
  loading: false,
  available: true,
  failed: false,
  fresh: true,
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    error: state.sessionFailure ? { status: 429 } : null,
    data: state.loggedIn ? { user: { id: 'synthetic' } } : null,
  }),
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
vi.mock('@/core-subscriptions/components/WalletBalance', () => ({
  WalletBalance: ({ href }: { href: string }) => (
    <a href={href}>Live balance</a>
  ),
}));
vi.mock('@/components/Link', () => ({
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    billing: {
      getBillingConfig: {
        useQuery: () => ({
          isFetchedAfterMount: true,
          data: { mode: state.mode },
        }),
      },
      getCustomerBillingState: {
        useQuery: () => ({
          data: state.available
            ? { subscription: state.subscription }
            : undefined,
          isFetchedAfterMount: state.fresh,
          isLoading: state.loading,
          isError: state.failed,
        }),
      },
    },
  },
}));
beforeEach(() => {
  state.loggedIn = true;
  state.sessionFailure = false;
  state.failed = false;
  state.fresh = true;
  state.mode = 'subscription-tokens';
  state.subscription = null;
  state.loading = false;
  state.available = true;
});
afterEach(cleanup);
it('takes a signed-in customer without current entitlement directly to billing', () => {
  render(<SubscribeOrTokens />);
  expect(
    screen.getByRole('link', { name: 'Subscribe' }).getAttribute('href')
  ).toBe('/account/billing');
  expect(screen.queryByText('Live balance')).toBeNull();
});
it('keeps a paid cancelled-at-end entitlement visible until its actual end', () => {
  state.subscription = { id: 'owned', status: 'canceled' };
  render(<SubscribeOrTokens />);
  expect(
    screen.getByRole('link', { name: 'Live balance' }).getAttribute('href')
  ).toBe('/account/billing');
  expect(screen.queryByText('Subscribe')).toBeNull();
});
it('shows the token balance without a subscription in tokens-only mode', () => {
  state.mode = 'tokens';
  state.available = false;
  render(<SubscribeOrTokens />);
  expect(screen.getByText('Live balance')).toBeTruthy();
});
it('shows neither an invented membership nor a purchase action while state is unavailable', () => {
  state.available = false;
  render(<SubscribeOrTokens />);
  expect(screen.queryByRole('link')).toBeNull();
});
it('stays hidden for an anonymous visitor', () => {
  state.loggedIn = false;
  render(<SubscribeOrTokens />);
  expect(screen.queryByRole('link')).toBeNull();
});

it('hides a stale paid subscription link when account access fails', () => {
  state.subscription = { id: 'old', status: 'active' };
  state.failed = true;
  render(<SubscribeOrTokens />);
  expect(screen.queryByRole('link')).toBeNull();
});

it.each(['subscription-tokens', 'tokens'])(
  'withholds cached billing controls after a failed session refresh in %s mode',
  (mode) => {
    state.mode = mode;
    state.sessionFailure = true;
    render(<SubscribeOrTokens />);
    expect(screen.queryByRole('link')).toBeNull();
  }
);

it('does not render a cached membership while verifying the current browser', () => {
  state.fresh = false;
  state.subscription = { id: 'old', status: 'active' };
  render(<SubscribeOrTokens />);
  expect(screen.queryByRole('link')).toBeNull();
});
