import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import AccountBillingPage from '@/app/(public)/account/billing/page';
import { IntlClientProvider } from '@/core/lib/i18n/IntlClientProvider';

vi.mock('@/config/billing-slots', () => ({ billingSlots: {} }));
vi.mock('@/core-subscriptions/components/SavedCards', () => ({
  SavedCards: () => null,
}));
vi.mock('@/i18n/navigation', () => ({ Link: 'a' }));

const viewer = vi.hoisted(() => ({
  id: 'login',
  organization: 'org-1',
  banned: false,
  actor: null as string | null,
  wrong: false,
  error: false,
  placeholder: '',
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: {
      user: { id: 'customer', banned: viewer.banned },
      session: {
        id: viewer.id,
        userId: viewer.wrong ? 'other' : 'customer',
        activeOrganizationId: viewer.organization,
        impersonatedBy: viewer.actor,
      },
    },
    isPending: false,
    error: viewer.error ? Error('private error') : null,
  }),
}));
vi.mock('@/core/lib/realtime/ws-client', () => ({
  useWebSocket: vi.fn(),
  useChannel: vi.fn(),
  subscribeWsState: () => () => {},
}));

const state = vi.hoisted(() => ({
  subscription: { planId: 'membership-eur', status: 'past_due' } as {
    planId: string;
    status: string;
  },
  plans: [
    {
      id: 'membership-eur',
      name: 'Acme membership (EUR)',
      displayName: '{brand} membership ({currency})',
      displayValues: { brand: 'Acme', currency: 'EUR' },
    },
    { id: 'free', name: 'Free' },
  ] as Array<Record<string, unknown>> | undefined,
}));

vi.mock('@/lib/trpc/client', () => {
  const query = (data: () => unknown) => ({
    useQuery: () => ({ data: data(), isFetchedAfterMount: true }),
  });
  const mutation = {
    useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
  };
  return {
    trpc: {
      billing: {
        getBillingConfig: query(() => ({
          mode: 'subscription',
          tokenPacks: [],
        })),
        getSubscription: query(() => state.subscription),
        getCustomerBillingState: query(() => ({
          accountId: 'org-1',
          subscription: state.subscription,
          canManage: true,
          canSubscribe: false,
          portalProviderId: null,
          tokenPackProviderIds: [],
        })),
        getTokenBalance: query(() => undefined),
        getPlans: query(() => state.plans),
        getProviders: query(() => []),
        createCheckoutSession: mutation,
        createPortalSession: mutation,
        purchaseTokenPack: mutation,
        resumeCheckout: mutation,
      },
    },
  };
});

const GERMAN = {
  General: {
    '{brand} membership ({currency})': '{brand}-Mitgliedschaft ({currency})',
    'Past due': 'Überfällig',
  },
};

afterEach(cleanup);

it('shows the translated plan name and status instead of raw identifiers', () => {
  render(
    <IntlClientProvider locale="de" messages={GERMAN}>
      <AccountBillingPage />
    </IntlClientProvider>
  );
  expect(screen.getByText('Acme-Mitgliedschaft (EUR)')).toBeTruthy();
  expect(
    screen
      .getByRole('link', { name: 'Get help with a payment' })
      .getAttribute('href')
  ).toBe('/de/account/support/new?topic=payment');
  expect(screen.getByText('Überfällig')).toBeTruthy();
  expect(screen.queryByText('membership-eur')).toBeNull();
  expect(screen.queryByText(/past_due/)).toBeNull();
});

it('falls back to the plan id and the raw status for unknown values', () => {
  state.subscription = { planId: 'legacy-gold', status: 'something_new' };
  render(
    <IntlClientProvider locale="en" messages={{}}>
      <AccountBillingPage />
    </IntlClientProvider>
  );
  expect(screen.getByText('legacy-gold')).toBeTruthy();
  expect(screen.getByText('something_new')).toBeTruthy();
});
