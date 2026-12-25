import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  clearBillingConfig,
  setBillingConfig,
} from '@/core-subscriptions/lib/billing-config';
import {
  type BillingAccountContext,
  readCustomerBillingState,
  requireBillingAdmin,
} from '@/core-subscriptions/lib/customer-billing-state';
import {
  ExistingCancellationState,
  type ExistingMembershipState,
} from '@/core-subscriptions/types/finite-access';

const state = vi.hoisted(() => ({
  eligible: undefined as undefined | ((planId: string | undefined) => boolean),
  role: 'owner',
  member: true,
  enabled: true,
  existing: null as ExistingMembershipState | null,
  existingFailure: false,
  checkout: null as {
    checkoutUrl: string;
    waiting: boolean;
    kind?: string;
    canResume?: boolean;
  } | null,
  current: null as { id: string; planId: string; status: string } | null,
  history: null as {
    providerId: string;
    providerCustomerId: string | null;
  } | null,
  resolve: vi.fn(async () => '00000000-0000-4000-8000-000000000001'),
}));
vi.mock('@/core-subscriptions/lib/replaceable-membership', () => ({
  membershipReplaceable: async () => false,
}));
vi.mock('@/core-subscriptions/lib/subscription-checkout', () => ({
  createSubscriptionCheckout: async (
    _params: unknown,
    create: (id: string) => Promise<unknown>
  ) => create('11111111-1111-4111-8111-111111111111'),
  readSubscriptionCheckout: async () => state.checkout,
  observeSubscriptionCheckout: async () => null,
  finishSubscriptionCheckout: async () => {},
}));
vi.mock('@/core-subscriptions/deps', () => ({
  getSubscriptionsDeps: () => ({
    resolveOrgId: state.resolve,
    isTokenPackPlanEligible: state.eligible,
    getExistingMembershipState: async () => {
      if (state.existingFailure)
        throw new Error('synthetic existing membership failure');
      return (
        state.existing ?? {
          access: null,
          collectionHeld: false,
          cancellation: {
            available: false,
            state: ExistingCancellationState.NONE,
          },
        }
      );
    },
    isBillingEnabled: () => state.enabled,
    getEnabledProviders: () => [
      {
        id: 'stripe',
        enabled: true,
        supportsCustomerPortal: true,
        supportsStoredPaymentMethods: true,
        supportsOneTimePayments: true,
      },
      {
        id: 'crypto',
        enabled: true,
        supportsCustomerPortal: false,
        supportsOneTimePayments: false,
      },
    ],
  }),
}));
vi.mock('@/core-subscriptions/lib/subscription-access', () => ({
  getEntitlementSubscription: async () => state.current,
}));
vi.mock('@/core-subscriptions/lib/subscription-service', () => ({
  getSubscription: async () => state.history,
}));
vi.mock('@/server/db/schema/organization', () => ({
  member: { role: 'role', organizationId: 'org', userId: 'user' },
}));
function context(): BillingAccountContext {
  return {
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (state.member ? [{ role: state.role }] : []),
          }),
        }),
      }),
      transaction: async (run: (tx: unknown) => unknown) => run({}),
    } as unknown as BillingAccountContext['db'],
    activeOrganizationId: '00000000-0000-4000-8000-000000000001',
    session: { user: { id: '00000000-0000-4000-8000-000000000002' } },
  };
}
beforeEach(() => {
  state.eligible = undefined;
  state.role = 'owner';
  state.member = true;
  state.enabled = true;
  state.existing = null;
  state.existingFailure = false;
  state.checkout = null;
  state.current = null;
  state.history = null;
  state.resolve.mockClear();
  setBillingConfig({ mode: 'subscription-tokens' });
});
afterEach(clearBillingConfig);
it('offers checkout for a returning owner whose retained subscription is no longer eligible', async () => {
  state.history = { providerId: 'crypto', providerCustomerId: 'old-customer' };
  expect(await readCustomerBillingState(context())).toMatchObject({
    canManage: true,
    canSubscribe: true,
    subscription: null,
    hasSubscriptionHistory: true,
    portalProviderId: null,
    savedCardsProviderId: null,
    tokenPackProviderIds: ['stripe'],
  });
  expect(state.resolve).toHaveBeenCalledWith(
    context().activeOrganizationId,
    context().session.user.id
  );
});
it('uses the current entitlement instead of stale display history', async () => {
  state.current = { id: crypto.randomUUID(), planId: 'paid', status: 'active' };
  state.history = {
    providerId: 'stripe',
    providerCustomerId: 'owned-customer',
  };
  expect(await readCustomerBillingState(context())).toMatchObject({
    canSubscribe: false,
    subscription: state.current,
    portalProviderId: 'stripe',
    savedCardsProviderId: 'stripe',
  });
});
it('does not offer owner billing actions to an ordinary member and refuses a portal caller through the shared guard', async () => {
  state.role = 'member';
  state.history = {
    providerId: 'stripe',
    providerCustomerId: 'owned-customer',
  };
  expect(await readCustomerBillingState(context())).toMatchObject({
    canManage: false,
    canSubscribe: false,
    portalProviderId: null,
    savedCardsProviderId: null,
    tokenPackProviderIds: [],
  });
  await expect(requireBillingAdmin(context())).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});
it('refuses an absent membership and never substitutes another organization', async () => {
  state.member = false;
  await expect(readCustomerBillingState(context())).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(requireBillingAdmin(context())).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});
it('respects disabled billing and mode boundaries without losing history', async () => {
  state.enabled = false;
  expect(await readCustomerBillingState(context())).toMatchObject({
    canSubscribe: false,
    portalProviderId: null,
    savedCardsProviderId: null,
    tokenPackProviderIds: [],
  });
  state.enabled = true;
  setBillingConfig({ mode: 'tokens' });
  state.history = { providerId: 'stripe', providerCustomerId: 'customer' };
  expect(await readCustomerBillingState(context())).toMatchObject({
    canSubscribe: false,
    portalProviderId: null,
    savedCardsProviderId: null,
    tokenPackProviderIds: ['stripe'],
  });
  setBillingConfig({ mode: 'subscription' });
  expect(await readCustomerBillingState(context())).toMatchObject({
    canSubscribe: true,
    portalProviderId: 'stripe',
    savedCardsProviderId: 'stripe',
    tokenPackProviderIds: [],
  });
});

it('does not treat a persisted free-tier subscription row as a paid checkout barrier', async () => {
  state.current = { id: crypto.randomUUID(), planId: 'free', status: 'active' };
  expect(await readCustomerBillingState(context())).toMatchObject({
    canSubscribe: true,
    subscription: null,
  });
});

it('shows finite feature access without claiming a paid subscription and suppresses held charge links', async () => {
  state.existing = {
    access: {
      kind: 'finite',
      id: crypto.randomUUID(),
      planId: 'pro',
      validUntil: '2026-12-01 00:00:00.000000',
      reviewAfter: null,
    },
    collectionHeld: true,
    cancellation: { available: false, state: ExistingCancellationState.NONE },
  };
  state.history = { providerId: 'stripe', providerCustomerId: 'old-customer' };
  state.checkout = {
    waiting: true,
    canResume: true,
    kind: 'subscription',
    checkoutUrl: 'https://example.test/old-checkout',
  };
  expect(await readCustomerBillingState(context())).toMatchObject({
    existingMembership: state.existing,
    subscription: null,
    canSubscribe: false,
    portalProviderId: null,
    savedCardsProviderId: null,
    checkout: { checkoutUrl: null, canResume: false },
    tokenPackProviderIds: ['stripe'],
  });
  state.checkout.kind = 'token_pack';
  expect((await readCustomerBillingState(context())).checkout).toMatchObject({
    checkoutUrl: null,
    canResume: true,
  });
});
it('propagates unavailable existing-biller evidence instead of offering a new subscription', async () => {
  state.existingFailure = true;
  await expect(readCustomerBillingState(context())).rejects.toThrow(
    'synthetic existing membership failure'
  );
});

it('never returns stored processor URLs through a cached billing query', async () => {
  state.checkout = {
    waiting: true,
    checkoutUrl: 'https://example.test/only-on-recheck',
  };
  expect((await readCustomerBillingState(context())).checkout).toMatchObject({
    checkoutUrl: null,
    canResume: false,
  });
});

it('withholds pack methods and resume when the configured plan policy refuses but keeps status and subscription actions', async () => {
  state.eligible = (planId) => planId === 'pro';
  state.checkout = {
    kind: 'token_pack',
    waiting: true,
    canResume: true,
    checkoutUrl: 'https://example.test/pack',
  };
  expect(await readCustomerBillingState(context())).toMatchObject({
    tokenPackProviderIds: [],
    checkout: { waiting: true, canResume: false, checkoutUrl: null },
  });
  state.checkout.kind = 'subscription';
  expect((await readCustomerBillingState(context())).checkout?.canResume).toBe(
    true
  );
  state.checkout.kind = 'token_pack';
  state.current = { id: crypto.randomUUID(), planId: 'pro', status: 'active' };
  expect(await readCustomerBillingState(context())).toMatchObject({
    tokenPackProviderIds: ['stripe'],
    checkout: { canResume: true },
  });
  state.current = null;
  state.existing = {
    access: {
      kind: 'finite',
      id: crypto.randomUUID(),
      planId: 'pro',
      validUntil: '2026-12-01 00:00:00.000000',
      reviewAfter: null,
    },
    collectionHeld: true,
    cancellation: { available: false, state: ExistingCancellationState.NONE },
  };
  expect(await readCustomerBillingState(context())).toMatchObject({
    tokenPackProviderIds: ['stripe'],
    checkout: { canResume: true },
    canSubscribe: false,
  });
  state.existing.access = null;
  expect(await readCustomerBillingState(context())).toMatchObject({
    tokenPackProviderIds: [],
    checkout: { canResume: false },
    canSubscribe: false,
  });
});

it('only provides a cancellation browser for an actionable signed-in owner', async () => {
  state.existing = {
    access: null,
    collectionHeld: true,
    cancellation: { available: true, state: ExistingCancellationState.NONE },
  };
  const ctx = context(),
    signed = {
      ...ctx,
      session: { ...ctx.session, session: { id: 'session' } },
    };
  expect(
    (await readCustomerBillingState(ctx)).cancellationBrowserId
  ).toBeNull();
  expect((await readCustomerBillingState(signed)).cancellationBrowserId).toBe(
    'session'
  );
  const impersonated = {
    ...ctx,
    session: {
      ...ctx.session,
      session: { id: 'session', impersonatedBy: 'staff' },
    },
  };
  expect(
    (await readCustomerBillingState(impersonated)).cancellationBrowserId
  ).toBeNull();
  state.role = 'member';
  expect(
    (await readCustomerBillingState(signed)).cancellationBrowserId
  ).toBeNull();
  state.role = 'owner';
  state.existing.cancellation.available = false;
  expect(
    (await readCustomerBillingState(signed)).cancellationBrowserId
  ).toBeNull();
});
