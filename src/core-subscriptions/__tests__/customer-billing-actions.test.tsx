import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import AccountBillingPage from '@/app/(public)/account/billing/page';
import * as purchaseBrowser from '@/core-payments/lib/purchase-browser';
import type { BillingSlots } from '@/core-subscriptions/components/billing-slots';
import type { ExistingMembershipState } from '@/core-subscriptions/types/finite-access';

// What a project puts into config/billing-slots.tsx. Empty like the file of the framework.
const slots = vi.hoisted((): { current: BillingSlots } => ({ current: {} }));
vi.mock('@/config/billing-slots', () => ({
  get billingSlots() {
    return slots.current;
  },
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(state.search),
}));
vi.mock('@/i18n/navigation', () => ({ Link: 'a' }));
vi.mock('@/core-subscriptions/components/SavedCards', () => ({
  SavedCards: () => null,
}));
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
type FailureOptions = { retry?: boolean; onError?: () => Promise<void> };
const state = vi.hoisted(() => ({
  current: null as { planId: string; status: string } | null,
  existing: null as ExistingMembershipState | null,
  billingError: false,
  walletError: false,
  cached: '',
  walletAccount: 'org-1',
  canManage: true,
  canSubscribe: true,
  portalProviderId: null as string | null,
  packProviders: ['card-two'] as string[],
  packPrice: 500,
  pack: vi.fn(),
  portal: vi.fn(),
  portalOptions: vi.fn(),
  resumeOptions: vi.fn(),
  checkout: vi.fn(),
  resume: vi.fn(),
  checkoutSuccess: null as
    null | ((result: { url: string; checkoutId: string }) => unknown),
  packSuccess: null as
    null | ((result: { url: string; checkoutId: string }) => unknown),
  checkoutOptions: null as FailureOptions | null,
  packOptions: null as FailureOptions | null,
  checkoutError: null as { message: string } | null,
  packError: null as { message: string } | null,
  portalError: null as { message: string } | null,
  pending: false,
  methodsAvailable: true,
  catalogueFailure: '',
  checkoutState: null as null | {
    id: string;
    kind?: string;
    status: string;
    paymentStatus: string;
    waiting: boolean;
    allowanceCredited: boolean;
    expectedAllowance: number;
    tokenBalance: number;
    checkoutUrl: string | null;
    canResume?: boolean;
  },
  refresh: vi.fn(),
  search: '',
  walletAt: 0,
  planCurrency: undefined as string | undefined,
  otherPacks: [] as { id: string; currency: string }[],
}));
vi.mock('next-intl', async (load) => ({
  ...(await load<typeof import('next-intl')>()),
  useLocale: () => 'en',
}));
vi.mock('@/core/lib/i18n/IntlClientProvider', () => ({
  usePublicLocale: () => 'en',
}));
vi.mock('@/core/lib/i18n/translations', () => ({
  useBlankTranslations:
    () => (text: string, values?: Record<string, unknown>) =>
      text.replace(/\{(\w+)\}/g, (match, key: string) =>
        String(values?.[key] ?? match)
      ),
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations:
    () => (text: string, values?: Record<string, unknown>) =>
      text.replace(/\{(\w+)\}/g, (match, key: string) =>
        String(values?.[key] ?? match)
      ),
  dataTranslations: () => (text: string) => text,
}));
vi.mock('@/components/public/TokenPackCard', () => ({
  TokenPackCard: ({ action }: { action: React.ReactNode }) => (
    <div>{action}</div>
  ),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    billing: {
      getBillingConfig: {
        useQuery: () => ({
          isPlaceholderData: viewer.placeholder === 'config',
          isError: state.catalogueFailure === 'config',
          data: {
            mode: 'subscription-tokens',
            tokenPacks: [
              {
                id: 'pack',
                name: 'Pack',
                priceCents: state.packPrice,
                tokens: 20,
              },
              ...state.otherPacks.map((pack) => ({
                ...pack,
                name: pack.id,
                priceCents: 700,
                tokens: 30,
              })),
            ],
          },
        }),
      },
      getCustomerBillingState: {
        useQuery: () => ({
          isFetchedAfterMount: state.cached !== 'billing',
          dataUpdatedAt: 100,
          data: {
            checkout: state.checkoutState,
            canManage: state.canManage,
            canSubscribe: state.canSubscribe,
            subscription: state.current,
            existingMembership: state.existing,
            accountId: 'org-1',
            portalProviderId: state.portalProviderId,
            tokenPackProviderIds: state.packProviders,
          },
          error: null,
          isError: state.billingError,
          refetch: state.refresh,
        }),
      },
      getPlans: {
        useQuery: () => ({
          isPlaceholderData: viewer.placeholder === 'plans',
          isError: state.catalogueFailure === 'plans',
          data: [
            {
              id: 'paid',
              name: 'Membership',
              description: '',
              currency: state.planCurrency,
              priceMonthly: 1999,
              priceYearly: 19999,
            },
          ],
        }),
      },
      getTokenBalance: {
        useQuery: () => ({
          isError: state.walletError,
          isFetchedAfterMount: state.cached !== 'wallet',
          dataUpdatedAt: state.walletAt,
          data: {
            orgId: state.walletAccount,
            balance: state.walletAt ? 47 : 0,
          },
        }),
      },
      getProviders: {
        useQuery: () => ({
          isPlaceholderData: viewer.placeholder === 'methods',
          isError: state.catalogueFailure === 'methods',
          data: state.methodsAvailable
            ? [
                { id: 'crypto', name: 'Crypto', enabled: true },
                {
                  id: 'card-two',
                  name: 'Card Two',
                  enabled: true,
                  supportsOneTimePayments: true,
                },
              ]
            : [],
        }),
      },
      createCheckoutSession: {
        useMutation: (
          options: FailureOptions & { onSuccess: typeof state.checkoutSuccess }
        ) => {
          state.checkoutOptions = options;

          state.checkoutSuccess = options.onSuccess;
          return {
            mutate: state.checkout,
            isPending: state.pending,
            error: state.checkoutError,
          };
        },
      },
      createPortalSession: {
        useMutation: (options: FailureOptions) => {
          state.portalOptions(options);
          return {
            mutate: state.portal,
            isPending: false,
            error: state.portalError,
          };
        },
      },
      resumeCheckout: {
        useMutation: (options: FailureOptions) => {
          state.resumeOptions(options);
          return {
            mutate: state.resume,
            isPending: false,
            error: null,
          };
        },
      },
      purchaseTokenPack: {
        useMutation: (
          options: FailureOptions & { onSuccess: typeof state.packSuccess }
        ) => {
          state.packOptions = options;

          state.packSuccess = options.onSuccess;
          return {
            mutate: state.pack,
            isPending: false,
            error: state.packError,
          };
        },
      },
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  state.current = null;
  state.existing = null;
  state.billingError = false;
  state.walletError = false;
  state.cached = '';
  state.walletAccount = 'org-1';
  Object.assign(viewer, {
    id: 'login',
    organization: 'org-1',
    banned: false,
    actor: null,
    wrong: false,
    error: false,
    placeholder: '',
  });
  state.canManage = true;
  state.canSubscribe = true;
  state.portalProviderId = null;
  state.packProviders = ['card-two'];
  state.packPrice = 500;
  state.checkoutError = null;
  state.packError = null;
  state.portalError = null;
  state.pending = false;
  state.methodsAvailable = true;
  state.catalogueFailure = '';
  state.checkoutState = null;
  state.checkoutSuccess = null;
  state.packSuccess = null;
  slots.current = {};
  state.search = '';
  state.walletAt = 0;
  state.planCurrency = undefined;
  state.otherPacks = [];
});
afterEach(cleanup);
vi.mock('@/core-subscriptions/components/ExistingBillingNotice', () => ({
  ExistingBillingNotice: () => <p>Existing billing is being protected</p>,
}));
it('shows carried-over membership and expiry without inventing a native paid plan, currency or checkout', () => {
  state.existing = {
    access: {
      kind: 'finite',
      id: crypto.randomUUID(),
      planId: 'paid',
      validUntil: '2026-12-01 00:00:00.000000',
      reviewAfter: null,
    },
    collectionHeld: true,
    cancellation: { available: false, state: 'none' },
  };
  state.canSubscribe = false;
  render(<AccountBillingPage />);
  expect(screen.getByText('Existing membership access')).toBeTruthy();
  expect(
    screen.getByText('Access until 2026-12-01 00:00:00 (UTC)')
  ).toBeTruthy();
  expect(screen.queryByText('No active membership')).toBeNull();
  expect(
    screen.queryByRole('form', { name: 'Subscription checkout' })
  ).toBeNull();
});
it('offers checkout after expiry rather than trusting the retained historical plan id', () => {
  render(<AccountBillingPage />);
  expect(
    screen.getByRole('form', { name: 'Subscription checkout' })
  ).toBeTruthy();
  expect(screen.getByText('No active membership')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Continue to checkout' }));
  expect(state.checkout).toHaveBeenCalledWith({
    quote: {
      account: 'org-1',
      currency: 'usd',
      priceCents: 1999,
      recurring: false,
    },
    planId: 'paid',
    providerId: 'crypto',
    interval: 'monthly',
  });
});
it('uses the server-selected portal provider and announces an explicit failure', () => {
  state.canSubscribe = false;
  state.current = { planId: 'paid', status: 'active' };
  state.portalProviderId = 'card-two';
  state.portalError = { message: 'Portal unavailable' };
  render(<AccountBillingPage />);
  expect(
    screen.queryByRole('form', { name: 'Subscription checkout' })
  ).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Manage Billing' }));
  expect(state.portal).toHaveBeenCalledExactlyOnceWith({
    account: 'org-1',
    providerId: 'card-two',
  });
  expect(screen.getByRole('alert').textContent).toBe(
    'Could not load billing options. Please reload and try again.'
  );
});
it('hides payment actions while the wallet belongs to a different account', () => {
  state.portalProviderId = 'card-two';
  state.walletAccount = 'org-2';
  render(<AccountBillingPage />);
  expect(screen.queryByRole('button', { name: 'Manage Billing' })).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('reload');
  expect(state.portal).not.toHaveBeenCalled();
});
it('uses a capable token processor, hides raw errors and leaves retry explicit', () => {
  state.packError = { message: 'Temporary processor failure' };
  render(<AccountBillingPage />);
  expect(state.pack).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toBe(
    'Checkout unavailable. Check your payment status before retrying.'
  );
  fireEvent.click(screen.getByRole('button', { name: 'Buy now' }));
  expect(state.pack).toHaveBeenCalledExactlyOnceWith({
    quote: { account: 'org-1', currency: 'usd', priceCents: 500, tokens: 20 },
    packId: 'pack',
    providerId: 'card-two',
  });
});
it('disables token purchases when unsupported and suppresses owner actions for a member', () => {
  state.canManage = false;
  state.canSubscribe = false;
  state.packProviders = [];
  render(<AccountBillingPage />);
  expect(screen.queryByRole('button', { name: 'Manage Billing' })).toBeNull();
  expect(
    screen.queryByRole('form', { name: 'Subscription checkout' })
  ).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('owner');
  fireEvent.click(screen.getByRole('button', { name: 'Buy now' }));
  expect(state.pack).not.toHaveBeenCalled();
});
it('blocks token checkout while another charge-capable action is pending', () => {
  state.pending = true;
  render(<AccountBillingPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Buy now' }));
  expect(state.pack).not.toHaveBeenCalled();
});

it('explains disabled billing and does not expose an enabled purchase action', () => {
  state.methodsAvailable = false;
  state.canSubscribe = false;
  state.packProviders = [];
  render(<AccountBillingPage />);
  expect(screen.getByText('Payments are currently unavailable.')).toBeTruthy();
  expect(
    screen.queryByRole('form', { name: 'Subscription checkout' })
  ).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Buy now' }));
  expect(state.pack).not.toHaveBeenCalled();
});

it('shows server-owned pending checkout and suppresses another purchase even if stale availability allows it', () => {
  state.checkoutState = {
    id: 'synthetic',
    status: 'pending',
    paymentStatus: 'unknown',
    waiting: true,
    allowanceCredited: false,
    expectedAllowance: 1000,
    tokenBalance: 0,
    checkoutUrl: null,
  };
  render(<AccountBillingPage />);
  expect(screen.getByText('Waiting for checkout confirmation')).toBeTruthy();
  expect(
    screen.queryByRole('form', { name: 'Subscription checkout' })
  ).toBeNull();
  expect(
    screen.getByText('Payment has not been confirmed by the provider.')
  ).toBeTruthy();
  expect(
    screen.getByText('Subscription tokens have not been confirmed yet.')
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(state.checkout).not.toHaveBeenCalled();
  expect(state.pack).not.toHaveBeenCalled();
});
it('separates accepted money from missing allowance and from active membership', () => {
  state.current = { planId: 'paid', status: 'active' };
  state.canSubscribe = false;
  state.checkoutState = {
    id: 'synthetic',
    status: 'pending',
    paymentStatus: 'accepted',
    waiting: true,
    allowanceCredited: false,
    expectedAllowance: 1000,
    tokenBalance: 0,
    checkoutUrl: null,
  };
  render(<AccountBillingPage />);
  expect(screen.getByText('Payment confirmed by the provider.')).toBeTruthy();
  expect(
    screen.getByText('Subscription tokens have not been confirmed yet.')
  ).toBeTruthy();
  expect(screen.getByText('Active')).toBeTruthy();
  expect(
    screen.queryByRole('form', { name: 'Subscription checkout' })
  ).toBeNull();
});
it('uses the confirmed checkout balance after polling and exposes the committed allowance fact', () => {
  state.checkoutState = {
    id: 'synthetic',
    status: 'fulfilled',
    paymentStatus: 'accepted',
    waiting: false,
    allowanceCredited: true,
    expectedAllowance: 1000,
    tokenBalance: 1000,
    checkoutUrl: null,
  };
  render(<AccountBillingPage />);
  expect(
    screen.getByText('Subscription tokens have been credited.')
  ).toBeTruthy();
  expect(screen.getByText('1,000')).toBeTruthy();
  cleanup();
  state.walletAt = 200;
  render(<AccountBillingPage />);
  expect(screen.getByText('47')).toBeTruthy();
  expect(screen.queryByText('1,000')).toBeNull();
});

it('shows a paid pack waiting for credit without offering the merchant again', () => {
  state.checkoutState = {
    id: 'pack',
    kind: 'token_pack',
    status: 'pending',
    paymentStatus: 'accepted',
    waiting: true,
    allowanceCredited: false,
    expectedAllowance: 1000,
    tokenBalance: 0,
    checkoutUrl: 'https://merchant.example/paid',
  };
  render(<AccountBillingPage />);
  expect(
    screen.getByText('Purchased tokens have not been confirmed yet.')
  ).toBeTruthy();
  expect(
    screen.queryByRole('button', { name: 'Return to existing checkout' })
  ).toBeNull();
  expect(state.pack).not.toHaveBeenCalled();
});
it('explains refund recovery independently from its earlier credit', () => {
  state.checkoutState = {
    id: 'pack',
    kind: 'token_pack',
    status: 'review',
    paymentStatus: 'refunded',
    waiting: true,
    allowanceCredited: true,
    expectedAllowance: 1000,
    tokenBalance: 1000,
    checkoutUrl: 'https://merchant.example/paid',
  };
  render(<AccountBillingPage />);
  expect(
    screen.getByText(
      'Refund confirmed; token adjustment is awaiting confirmation.'
    )
  ).toBeTruthy();
  expect(screen.queryByText('Purchased tokens have been credited.')).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'Return to existing checkout' })
  ).toBeNull();
});
it('shows a completed refund without claiming a new credit', () => {
  state.checkoutState = {
    id: 'pack',
    kind: 'token_pack',
    status: 'refunded',
    paymentStatus: 'refunded',
    waiting: false,
    allowanceCredited: false,
    expectedAllowance: 1000,
    tokenBalance: 0,
    checkoutUrl: null,
  };
  render(<AccountBillingPage />);
  expect(screen.getByText('Payment refunded')).toBeTruthy();
  expect(screen.getByText('Payment refunded by the provider.')).toBeTruthy();
  expect(
    screen.queryByText('Purchased tokens have not been confirmed yet.')
  ).toBeNull();
});

it.each(['subscription', 'token_pack'] as const)(
  'passes the returned %s reservation UUID to the bounded handoff',
  async (kind) => {
    const handoff = vi
      .spyOn(purchaseBrowser, 'handoffHostedPurchaseCheckout')
      .mockResolvedValue(undefined);
    try {
      render(<AccountBillingPage />);
      const checkoutId = crypto.randomUUID();
      const result = {
        checkoutId,
        url: 'https://processor.example/checkout?checkout=not-the-native-id',
      };
      await act(async () => {
        await (
          kind === 'subscription' ? state.checkoutSuccess : state.packSuccess
        )?.(result);
      });
      expect(handoff).toHaveBeenCalledExactlyOnceWith(
        null,
        { checkoutId, kind },
        expect.any(Function)
      );
    } finally {
      handoff.mockRestore();
    }
  }
);

it('requests a fresh handoff by checkout ID and hides recovery for an ambiguous outcome', () => {
  const id = crypto.randomUUID();
  state.checkoutState = {
    id,
    waiting: true,
    status: 'pending',
    canResume: true,
    paymentStatus: 'unknown',
    allowanceCredited: false,
    expectedAllowance: 1,
    tokenBalance: 0,
    checkoutUrl: null,
  };
  const view = render(<AccountBillingPage />);
  fireEvent.click(
    screen.getByRole('button', { name: 'Return to existing checkout' })
  );
  expect(state.resume).toHaveBeenCalledExactlyOnceWith({ checkoutId: id });
  expect(state.checkout).not.toHaveBeenCalled();
  expect(state.pack).not.toHaveBeenCalled();
  state.checkoutState.status = 'review';
  view.rerender(<AccountBillingPage />);
  expect(
    screen.queryByRole('button', { name: 'Return to existing checkout' })
  ).toBeNull();
});

it.each(['billing', 'wallet'])(
  'hides prior plan, wallet and purchase actions after a failed %s authorization',
  (source) => {
    state.current = { planId: 'paid', status: 'active' };
    state.portalProviderId = 'card-two';
    const { rerender } = render(<AccountBillingPage />);
    expect(screen.getByText('Token Balance')).toBeTruthy();
    state.billingError = source === 'billing';
    state.walletError = source === 'wallet';
    rerender(<AccountBillingPage />);
    expect(screen.getByRole('alert').textContent).toContain(
      'Could not load billing options'
    );
    expect(screen.queryByText('Token Balance')).toBeNull();
    expect(screen.queryByText('Manage Billing')).toBeNull();
    expect(screen.queryByText('Buy now')).toBeNull();
    expect(state.pack).not.toHaveBeenCalled();
  }
);

it.each(['checkout', 'pack'] as const)(
  'waits for a fresh payment state and never automatically retries an uncertain %s',
  async (kind) => {
    state.checkoutError = { message: 'unreviewed details' };
    render(<AccountBillingPage />);
    const options =
      kind === 'checkout' ? state.checkoutOptions : state.packOptions;
    expect(options?.retry).toBe(false);
    if (!options?.onError) throw Error('Missing recovery');
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.refresh.mockReturnValueOnce(pending);
    let done = false;
    const recovery = options.onError().then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(state.refresh).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    release();
    await recovery;
    expect(screen.queryByText('unreviewed details')).toBeNull();
    expect(
      screen.getByText(
        'Checkout unavailable. Check your payment status before retrying.'
      )
    ).toBeTruthy();
    expect(state.pack).not.toHaveBeenCalled();
    expect(state.checkout).not.toHaveBeenCalled();
  }
);

it('never silently changes the selected token processor when permissions or availability refresh', () => {
  state.packProviders = ['crypto', 'card-two'];
  const view = render(<AccountBillingPage />);
  const picker = () =>
    screen.getByRole<HTMLSelectElement>('combobox', {
      name: 'Token payment method',
    });
  fireEvent.change(picker(), { target: { value: 'card-two' } });
  state.packProviders = ['crypto'];
  view.rerender(<AccountBillingPage />);
  expect(picker().value).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Buy now' }));
  expect(state.pack).not.toHaveBeenCalled();
  fireEvent.change(picker(), { target: { value: 'crypto' } });
  fireEvent.click(screen.getByRole('button', { name: 'Buy now' }));
  expect(state.pack).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ providerId: 'crypto' })
  );
});
it.each(['methods', 'plans', 'config'])(
  'drops stale customer purchase actions on a failed %s refresh',
  (which) => {
    const view = render(<AccountBillingPage />);
    expect(screen.getByText('Buy now')).toBeTruthy();
    state.catalogueFailure = which;
    view.rerender(<AccountBillingPage />);
    expect(screen.queryByText('Buy now')).toBeNull();
    expect(
      screen.queryByRole('form', { name: 'Subscription checkout' })
    ).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(
      'Could not load billing options.'
    );
  }
);

it('keeps pending payment status and recovery visible during a catalogue outage', () => {
  state.catalogueFailure = 'plans';
  state.checkoutState = {
    id: 'synthetic',
    status: 'pending',
    paymentStatus: 'unknown',
    waiting: true,
    allowanceCredited: false,
    expectedAllowance: 1000,
    tokenBalance: 0,
    checkoutUrl: null,
  };

  render(<AccountBillingPage />);
  expect(screen.getByText('Waiting for checkout confirmation')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Check status' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Buy now' })).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain(
    'Could not load billing options.'
  );
});

it('keeps the original default token method when an earlier provider becomes available and stops if the original disappears', () => {
  state.current = { planId: 'membership-usd', status: 'active' };
  const view = render(<AccountBillingPage />);
  const picker = () =>
    screen.getByRole<HTMLSelectElement>('combobox', {
      name: 'Token payment method',
    });
  expect(picker().value).toBe('card-two');
  state.packProviders = ['crypto', 'card-two'];
  view.rerender(<AccountBillingPage />);
  expect(picker().value).toBe('card-two');
  state.packProviders = ['crypto'];
  view.rerender(<AccountBillingPage />);
  expect(picker().value).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Buy now' }));
  expect(state.pack).not.toHaveBeenCalled();
});

it('requires a new method confirmation after pack terms change', () => {
  state.current = { planId: 'membership-usd', status: 'active' };
  const view = render(<AccountBillingPage />);
  state.packPrice = 600;
  view.rerender(<AccountBillingPage />);
  const picker = screen.getByRole<HTMLSelectElement>('combobox', {
    name: 'Token payment method',
  });
  expect(picker.value).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Buy now' }));
  expect(state.pack).not.toHaveBeenCalled();
  fireEvent.change(picker, { target: { value: 'card-two' } });
  fireEvent.click(screen.getByRole('button', { name: 'Buy now' }));
  expect(state.pack).toHaveBeenCalledExactlyOnceWith({
    packId: 'pack',
    providerId: 'card-two',
    quote: { priceCents: 600, currency: 'usd', tokens: 20, account: 'org-1' },
  });
});

it.each(['wallet', 'billing'])(
  'does not display a prior account or offer actions with cached %s data',
  (source) => {
    state.current = { planId: 'membership-usd', status: 'active' };
    state.cached = source;
    const view = render(<AccountBillingPage />);
    expect(screen.queryByText('Buy now')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Loading...');
    state.cached = '';
    view.rerender(<AccountBillingPage />);
    expect(screen.getByText('Buy now')).toBeTruthy();
  }
);

it('requires explicit retries for all payment handoffs', () => {
  render(<AccountBillingPage />);
  for (const options of [
    state.checkoutOptions,
    state.packOptions,
    state.portalOptions.mock.calls.at(-1)?.[0],
    state.resumeOptions.mock.calls.at(-1)?.[0],
  ])
    expect(options).toMatchObject({ retry: false, networkMode: 'always' });
});
it.each(['config', 'methods', 'plans'])(
  'hides paid offers while %s data is a placeholder',
  (kind) => {
    state.current = { planId: 'membership-usd', status: 'active' };
    viewer.placeholder = kind;
    render(<AccountBillingPage />);
    expect(screen.queryByText('Buy now')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  }
);
it.each(['wrong', 'banned', 'actor', 'error', 'organization'] as const)(
  'does not expose billing data to a mismatched %s view',
  (field) => {
    state.current = { planId: 'membership-usd', status: 'active' };
    if (field === 'actor') viewer.actor = 'staff';
    else if (field === 'organization') viewer.organization = 'other';
    else viewer[field] = true;
    render(<AccountBillingPage />);
    expect(screen.queryByText('Buy now')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText('private error')).toBeNull();
  }
);
it('does not refresh or redirect a replacement login when the previous checkout settles', async () => {
  const view = render(<AccountBillingPage />);
  const stale = state.checkoutOptions;
  const portal = state.portalOptions.mock.calls.at(-1)?.[0];
  viewer.id = 'replacement';
  view.rerender(<AccountBillingPage />);
  if (!stale?.onError) throw Error('Missing recovery');
  await stale.onError();
  expect(state.refresh).not.toHaveBeenCalled();
  const read = vi.fn(() => '/account/billing');
  portal.onSuccess({
    get url() {
      return read();
    },
  });
  expect(read).not.toHaveBeenCalled();
});

it('cancels the final analytics navigation after a login change', async () => {
  const handoff = vi
    .spyOn(purchaseBrowser, 'handoffHostedPurchaseCheckout')
    .mockResolvedValue(undefined);
  try {
    const view = render(<AccountBillingPage />);
    const read = vi.fn(() => '/checkout');
    await act(async () => {
      await state.checkoutSuccess?.({
        checkoutId: crypto.randomUUID(),
        get url() {
          return read();
        },
      });
    });
    expect(handoff).toHaveBeenCalledOnce();
    const navigate = handoff.mock.calls[0]?.[2];
    expect(navigate).toBeTypeOf('function');
    viewer.id = 'replacement';
    view.rerender(<AccountBillingPage />);
    read.mockClear();
    navigate?.();
    expect(read).not.toHaveBeenCalled();
  } finally {
    handoff.mockRestore();
  }
});

const buttons = () => screen.queryAllByRole('button', { name: 'Buy now' });
const membershipForm = () =>
  screen.queryByRole('form', { name: 'Subscription checkout' });
const accepted = {
  id: 'confirmed',
  status: 'fulfilled',
  paymentStatus: 'accepted',
  waiting: false,
  allowanceCredited: true,
  expectedAllowance: 0,
  tokenBalance: 0,
  checkoutUrl: null,
};

it('lists packs only in the currency the member already pays in', () => {
  state.otherPacks = [{ id: 'pack-eur', currency: 'EUR' }];
  render(<AccountBillingPage />);
  expect(buttons()).toHaveLength(2);
  cleanup();
  state.current = { planId: 'paid', status: 'active' };
  state.planCurrency = 'EUR';
  render(<AccountBillingPage />);
  expect(buttons()).toHaveLength(1);
  fireEvent.click(buttons()[0]);
  expect(state.pack).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ packId: 'pack-eur' })
  );
});

it('preselects the membership of an offer in the address without buying it', () => {
  state.search = 'offer=yearly';
  slots.current.readOffer = (query) =>
    query.getAll('offer')[0] === 'yearly'
      ? { kind: 'membership', planId: 'paid', interval: 'yearly' }
      : undefined;
  render(<AccountBillingPage />);
  expect(
    screen.getByRole<HTMLSelectElement>('combobox', { name: 'Billing period' })
      .value
  ).toBe('yearly');
  expect(buttons()).toHaveLength(0);
  expect(
    screen
      .getByText('View all billing options')
      .closest('a')
      ?.getAttribute('href')
  ).toBe('/account/billing');
  expect(state.checkout).not.toHaveBeenCalled();
});

it('shows only the pack of an offer, and none to a member who may not buy it', () => {
  state.otherPacks = [{ id: 'pack-eur', currency: 'EUR' }];
  slots.current = {
    readOffer: () => ({ kind: 'tokens', pack: { id: 'pack-eur' } }),
    canBuyPacks: ({ subscription }) => subscription?.planId === 'paid',
  };
  const view = render(<AccountBillingPage />);
  expect(buttons()).toHaveLength(0);
  expect(
    screen.getByText('An active membership is required for this token offer.')
  ).toBeTruthy();
  state.current = { planId: 'paid', status: 'active' };
  view.rerender(<AccountBillingPage />);
  expect(buttons()).toHaveLength(1);
  expect(membershipForm()).toBeNull();
  expect(state.pack).not.toHaveBeenCalled();
  fireEvent.click(buttons()[0]);
  expect(state.pack).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ packId: 'pack-eur' })
  );
});

it('sells nothing for an offer that is no longer available', () => {
  slots.current.readOffer = () => 'unavailable';
  render(<AccountBillingPage />);
  expect(screen.getByText(/^This offer is unavailable\./)).toBeTruthy();
  expect(membershipForm()).toBeNull();
  expect(buttons()).toHaveLength(0);
});

it('hides packs and an unfinished pack payment from a member who may not buy packs', () => {
  slots.current.canBuyPacks = () => false;
  state.checkoutState = {
    ...accepted,
    kind: 'token_pack',
    waiting: true,
    status: 'pending',
    canResume: true,
    paymentStatus: 'unknown',
  };
  const view = render(<AccountBillingPage />);
  expect(
    screen.queryByRole('button', { name: 'Return to existing checkout' })
  ).toBeNull();
  expect(screen.getByRole('button', { name: 'Check status' })).toBeTruthy();
  state.checkoutState = null;
  view.rerender(<AccountBillingPage />);
  expect(buttons()).toHaveLength(0);
  expect(membershipForm()).toBeTruthy();
});

it('keeps the intro of a project when the billing state cannot be read', () => {
  slots.current.Intro = function Intro() {
    return <p>Project intro</p>;
  };
  const view = render(<AccountBillingPage />);
  expect(screen.getByText('Project intro')).toBeTruthy();
  state.billingError = true;
  view.rerender(<AccountBillingPage />);
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByText('Project intro')).toBeTruthy();
});

it('reports a confirmed payment only to a member who came back from a checkout', () => {
  slots.current.PurchaseConfirmed = function Confirmed({
    checkoutId,
    current,
  }) {
    return <p>{`Returned ${checkoutId} ${current}`}</p>;
  };
  state.checkoutState = accepted;
  const view = render(<AccountBillingPage />);
  const shown = () => screen.queryByText(/^Returned/)?.textContent;
  expect(shown()).toBeUndefined();
  state.search = 'checkout=confirmed';
  view.rerender(<AccountBillingPage />);
  expect(shown()).toBe('Returned confirmed true');
  state.search = 'checkout=another';
  view.rerender(<AccountBillingPage />);
  expect(shown()).toBe('Returned another false');
  state.search = 'checkout=confirmed';
  state.checkoutState = { ...accepted, paymentStatus: 'unknown' };
  view.rerender(<AccountBillingPage />);
  expect(shown()).toBeUndefined();
});

it('leaves purchase analytics out of a checkout that the project does not track', async () => {
  const handoff = vi
    .spyOn(purchaseBrowser, 'handoffHostedPurchaseCheckout')
    .mockResolvedValue(undefined);
  const tracks = vi.fn(() => false);
  slots.current.tracksCheckout = tracks;
  try {
    render(<AccountBillingPage />);
    const result = { checkoutId: crypto.randomUUID(), url: '#paid' };
    await act(async () => {
      await state.checkoutSuccess?.(result);
    });
    expect(tracks).toHaveBeenCalledExactlyOnceWith(result);
    expect(handoff).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('#paid');
  } finally {
    handoff.mockRestore();
    window.location.hash = '';
  }
});
