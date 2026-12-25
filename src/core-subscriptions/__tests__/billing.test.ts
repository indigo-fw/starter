import { clearBillingConfig, setBillingConfig } from '../lib/billing-config';
import { applyDiscount, validateCode } from '../lib/discount-service';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getSubscription } from '@/core-subscriptions/lib/subscription-service';
import { billingRouter } from '@/core-subscriptions/routers/billing';
import { BillingCheckoutKind } from '@/core-subscriptions/types/checkout';
import { clearHooks, registerHook } from '@/core/lib/module/module-hooks';
import { createMockCtx } from '@/server/routers/__tests__/test-helpers';
// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { asMock } from '@/test-utils';

// ---------------------------------------------------------------------------
// Mock ALL external dependencies BEFORE imports
// ---------------------------------------------------------------------------

// Unit tests supply no session rows. Integration tests exercise the real database handoff.
const summaryCheck = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/core-subscriptions/lib/billing-summary', () => ({
  verifyBillingSummary: summaryCheck,
  withPersonalDiscount: async <T>(
    _ctx: unknown,
    run: (tx: object) => Promise<T>
  ) => run({ discountTransaction: true }),
}));
vi.mock('@/core-subscriptions/lib/checkout-resume', () => ({
  requireCheckoutBrowser: () => 'synthetic',
  closeUnpaidCardPage: async () => undefined,
  unpaidCardPage: async () => undefined,
  checkPortal: async () => 'cus_123',
  releaseCheckout: async (
    _ctx: unknown,
    result: { url: string; checkoutId: string }
  ) => {
    expect(result.checkoutId).toBe('11111111-1111-4111-8111-111111111111');
    return result.url;
  },
  releasePortal: async (
    _ctx: unknown,
    _org: string,
    _provider: string,
    url: string
  ) => ({ url }),
}));
vi.mock('@/core-subscriptions/lib/subscription-checkout', () => ({
  createSubscriptionCheckout: async (
    _params: unknown,
    create: (
      id: string,
      discount?: { usageId: string; discountCodeId: string; discount: unknown },
      firstCharge?: { amountCents: number; currency: string }
    ) => Promise<{ url: string; providerId: string }>,
    request?: { expectedDiscount: unknown }
  ) => ({
    ...(await create(
      '11111111-1111-4111-8111-111111111111',
      request && {
        usageId: 'usage-1',
        discountCodeId: 'code-1',
        discount: request.expectedDiscount,
      },
      request && { amountCents: 900, currency: 'usd' }
    )),
    checkoutId: '11111111-1111-4111-8111-111111111111',
  }),
  createTokenPackCheckout: async (
    _params: unknown,
    create: (id: string) => Promise<{ url: string; providerId: string }>
  ) => ({
    ...(await create('11111111-1111-4111-8111-111111111111')),
    checkoutId: '11111111-1111-4111-8111-111111111111',
  }),
  readSubscriptionCheckout: async () => null,
  observeSubscriptionCheckout: async () => null,
  finishSubscriptionCheckout: async () => {},
}));
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: vi.fn().mockResolvedValue(null),
    },
  },
}));

vi.mock('@/core/lib/infra/redis', () => ({
  getRedis: vi.fn().mockReturnValue(null),
}));

vi.mock('@/core/lib/api/trpc-rate-limit', () => ({
  applyRateLimit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/core/policy', () => ({
  Policy: {
    for: vi.fn().mockReturnValue({
      canAccessAdmin: vi.fn().mockReturnValue(true),
      can: vi.fn().mockReturnValue(true),
    }),
  },
  Role: {
    USER: 'user',
    EDITOR: 'editor',
    ADMIN: 'admin',
    SUPERADMIN: 'superadmin',
  },
}));

vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: vi.fn().mockReturnValue({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('@/core/crud/admin-crud', () => ({
  buildAdminList: vi.fn().mockResolvedValue({
    results: [],
    total: 0,
    page: 1,
    pageSize: 20,
    totalPages: 0,
  }),
  buildStatusCounts: vi.fn().mockResolvedValue({
    all: 0,
    published: 0,
    draft: 0,
    scheduled: 0,
    trashed: 0,
  }),
  ensureSlugUnique: vi.fn().mockResolvedValue(undefined),
  softDelete: vi.fn().mockResolvedValue(undefined),
  softRestore: vi.fn().mockResolvedValue(undefined),
  permanentDelete: vi.fn().mockResolvedValue(undefined),
  fetchOrNotFound: vi.fn(),
  updateContentStatus: vi.fn().mockResolvedValue(undefined),
  generateCopySlug: vi.fn().mockResolvedValue('slug-copy'),
  getTranslationSiblings: vi.fn().mockResolvedValue([]),
  serializeExport: vi
    .fn()
    .mockReturnValue({ data: '[]', contentType: 'application/json' }),
  prepareTranslationCopy: vi.fn().mockResolvedValue({
    slug: 'slug-en',
    translationGroup: 'group-1',
    previewToken: 'tok',
  }),
  parsePagination: vi
    .fn()
    .mockImplementation((input: { page?: number; pageSize?: number }) => {
      const page = input.page ?? 1;
      const pageSize = input.pageSize ?? 100;
      return { page, pageSize, offset: (page - 1) * pageSize };
    }),
  paginatedResult: vi
    .fn()
    .mockImplementation(
      (items: unknown[], total: number, page: number, pageSize: number) => ({
        results: items,
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      })
    ),
}));

vi.mock('@/core/lib/infra/audit', () => ({
  logAudit: vi.fn(),
}));

// Note: core-payments factory is no longer imported by billing.ts.
// Payment capabilities are accessed through getSubscriptionsDeps() DI.

// Mock subscription service
vi.mock('@/core-subscriptions/lib/subscription-service', () => ({
  getSubscription: vi.fn().mockResolvedValue(null),
}));

// Mock discount service
vi.mock('@/core-subscriptions/lib/discount-service', () => ({
  validateCode: vi
    .fn()
    .mockResolvedValue({ valid: true, finalPriceCents: 1000 }),
  applyDiscount: vi.fn().mockResolvedValue({
    discount: { type: 'percentage', value: 10 },
    usageId: 'usage-1',
    discountCodeId: 'code-1',
  }),
  removeDiscount: vi.fn().mockResolvedValue(undefined),
  getActiveDiscount: vi.fn().mockResolvedValue(null),
}));

const checks = vi.hoisted(() => vi.fn(async () => 'screen'));
vi.mock('@/core-payments/lib/review-inbox', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/core-payments/lib/review-inbox')
  >()),
  authorizeBillingReview: checks,
}));
vi.mock('@/core/lib/infra/stats-cache', () => ({
  getStats: vi
    .fn()
    .mockImplementation((_key: string, fetchFn: () => Promise<unknown>) =>
      fetchFn()
    ),
}));

// Inline plan data inside deps mock
const mockPlans = [
  {
    id: 'free',
    name: 'Free',
    description: 'Free plan',
    providerPrices: {},
    priceMonthly: 0,
    priceYearly: 0,
    features: {
      maxMembers: 1,
      maxStorageMb: 100,
      customDomain: false,
      apiAccess: false,
      prioritySupport: false,
    },
    displayFeatures: ['1 member'],
    cta: 'Get Started',
  },
  {
    id: 'pro',
    name: 'Pro',
    description: 'Pro plan',
    providerPrices: {
      stripe: { monthly: 'price_pro_monthly', yearly: 'price_pro_yearly' },
    },
    priceMonthly: 4900,
    priceYearly: 49000,
    trialDays: 14,
    features: {
      maxMembers: 20,
      maxStorageMb: 10240,
      customDomain: true,
      apiAccess: true,
      prioritySupport: false,
    },
    displayFeatures: ['20 members'],
    cta: 'Start Trial',
    popular: true,
  },
];
const headerState = vi.hoisted(() => ({
  balance: vi.fn(),
  native: vi.fn(),
  existing: vi.fn(),
}));
vi.mock('@/core-subscriptions/lib/token-service', () => ({
  getTokenBalanceRecord: headerState.balance,
}));
vi.mock(
  '@/core-subscriptions/lib/subscription-access',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@/core-subscriptions/lib/subscription-access')
    >()),
    getEntitlementSubscription: headerState.native,
  })
);
const mockBillingDeps = {
  getExistingMembershipState: headerState.existing,
  getPlans: () => mockPlans,
  getPlan: (id: string) => mockPlans.find((p: { id: string }) => p.id === id),
  getPlanByProviderPriceId: (_providerId: string, priceId: string) =>
    mockPlans.find((p: any) => {
      const prices = p.providerPrices?.['stripe'];
      if (!prices) return false;
      return prices.monthly === priceId || prices.yearly === priceId;
    }),
  getProviderPriceId: (plan: any, providerId: string, interval: string) => {
    const prices = plan.providerPrices?.[providerId];
    if (!prices) return null;
    return prices[interval] ?? null;
  },
  getEnabledProviderConfigs: () => [],
  resolveOrgId: vi.fn().mockResolvedValue('org-1'),
  sendOrgNotification: vi.fn(),
  enqueueTemplateEmail: vi.fn().mockResolvedValue(undefined),
  broadcastEvent: vi.fn(),
  // Cross-module payment deps (via DI)
  getProvider: vi.fn().mockResolvedValue(null),
  isBillingEnabled: vi.fn().mockReturnValue(false),
  getEnabledProviders: vi.fn().mockReturnValue([]),
  getTransactionRevenue: vi.fn().mockResolvedValue([]),
  getRecentTransactions: vi.fn().mockResolvedValue([]),
  getRevenueOverTime: vi.fn().mockResolvedValue([]),
  runReconciliation: vi.fn().mockResolvedValue(undefined),
};
vi.mock('@/core-subscriptions/deps', () => ({
  getSubscriptionsDeps: () => mockBillingDeps,
  setSubscriptionsDeps: vi.fn(),
}));

vi.mock('@/server/db/schema', () => ({
  member: {
    organizationId: 'member.organization_id',
    userId: 'member.user_id',
    role: 'member.role',
  },
  saasSubscriptions: {
    id: 'saas_subscriptions.id',
    organizationId: 'saas_subscriptions.organization_id',
    planId: 'saas_subscriptions.plan_id',
    providerId: 'saas_subscriptions.provider_id',
    providerPriceId: 'saas_subscriptions.provider_price_id',
    status: 'saas_subscriptions.status',
    updatedAt: 'saas_subscriptions.updated_at',
  },
  saasPaymentTransactions: {
    id: 'saas_payment_transactions.id',
    createdAt: 'saas_payment_transactions.created_at',
  },
  saasDiscountCodes: {
    id: 'saas_discount_codes.id',
    isActive: 'saas_discount_codes.is_active',
  },
}));

vi.mock('@/lib/env', () => ({
  env: {
    DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
    BETTER_AUTH_SECRET: 'test-secret',
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    DEEPL_API_KEY: '',
  },
}));

vi.mock('@/server/lib/resolve-org', () => ({
  resolveOrgId: vi.fn().mockResolvedValue('org-1'),
}));

// Convenience aliases for mocking payment deps (accessed via getSubscriptionsDeps())
const isBillingEnabled = mockBillingDeps.isBillingEnabled;
const getProvider = mockBillingDeps.getProvider;
const getEnabledProviders = mockBillingDeps.getEnabledProviders;

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const ORG_ID = 'org-1';

const MOCK_MEMBER_OWNER = {
  organizationId: ORG_ID,
  userId: 'user-1',
  role: 'owner',
};
const MOCK_MEMBER_REGULAR = {
  organizationId: ORG_ID,
  userId: 'user-1',
  role: 'member',
};

const MOCK_SUBSCRIPTION = {
  id: 'sub-1',
  organizationId: ORG_ID,
  providerId: 'stripe',
  providerCustomerId: 'cus_123',
  providerSubscriptionId: 'sub_123',
  providerPriceId: 'price_pro_monthly',
  planId: 'pro',
  status: 'active',
  currentPeriodStart: new Date('2025-01-01'),
  currentPeriodEnd: new Date('2025-02-01'),
  cancelAtPeriodEnd: false,
  trialEnd: null,
  createdAt: new Date('2025-01-01'),
  updatedAt: new Date('2025-01-01'),
};

const MOCK_PROVIDER = {
  config: {
    id: 'stripe',
    name: 'Stripe',
    enabled: true,
    supportsCustomerPortal: true,
    supportsOneTimePayments: true,
    allowedIntervals: ['monthly', 'yearly'] as Array<'monthly' | 'yearly'>,
  },
  createCheckout: vi.fn().mockResolvedValue({
    url: 'https://checkout.stripe.com/pay/xxx',
    providerId: 'stripe',
  }),
  createPortalSession: vi
    .fn()
    .mockResolvedValue('https://billing.stripe.com/session/xxx'),
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('billingRouter', () => {
  it.each(['subscription', 'balance', 'transactions'] as const)(
    'refuses a stale foreign account for customer %s reads',
    async (operation) => {
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      const caller = billingRouter.createCaller(ctx as never);
      const request =
        operation === 'subscription'
          ? caller.getSubscription()
          : operation === 'balance'
            ? caller.getTokenBalance()
            : caller.getTokenTransactions({ limit: 10 });
      await expect(request).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(getSubscription).not.toHaveBeenCalled();
    }
  );
  beforeEach(() => {
    vi.clearAllMocks();
    mockBillingDeps.resolveOrgId.mockImplementation(
      async (activeOrgId: string | null) => {
        if (activeOrgId) return activeOrgId;
        throw new Error('No active organization selected');
      }
    );
    asMock(isBillingEnabled).mockReturnValue(false);
    asMock(getEnabledProviders).mockReturnValue([
      MOCK_PROVIDER.config,
    ] as never);
    asMock(getProvider).mockResolvedValue(null);
    asMock(getSubscription).mockResolvedValue(null);
    // Reset MOCK_PROVIDER function mocks
    MOCK_PROVIDER.createCheckout.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/xxx',
      providerId: 'stripe',
    });
    MOCK_PROVIDER.createPortalSession.mockResolvedValue(
      'https://billing.stripe.com/session/xxx'
    );
  });

  // =========================================================================
  // getPlans
  // =========================================================================
  describe('wallet navigation', () => {
    const scope = { owner: 'user-1', organization: ORG_ID };
    function wallet() {
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      return billingRouter.createCaller(ctx as never);
    }
    it('rejects stale display scopes before reading balances', async () => {
      for (const input of [
        { ...scope, owner: 'user-2' },
        { ...scope, organization: null },
      ])
        await expect(wallet().getTokenBalance(input)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      await expect(
        wallet().getTokenBalance({ ...scope, owner: '' })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(headerState.balance).not.toHaveBeenCalled();
    });
    it('preserves unscoped reads and checks both forms of membership for scoped reads', async () => {
      setBillingConfig({ mode: 'subscription-tokens' });
      try {
        headerState.balance.mockResolvedValue({ balance: 5, planBalance: 3 });
        expect(await wallet().getTokenBalance()).not.toHaveProperty(
          'presentation'
        );
        expect(headerState.native).not.toHaveBeenCalled();
        headerState.native.mockResolvedValueOnce({ planId: 'plus' });
        expect(await wallet().getTokenBalance(scope)).toMatchObject({
          balance: 8,
          presentation: 'tokens',
        });
        expect(headerState.existing).not.toHaveBeenCalled();
        headerState.existing
          .mockResolvedValueOnce({
            access: { planId: 'old' },
            collectionHeld: true,
          })
          .mockResolvedValueOnce({ access: null, collectionHeld: true })
          .mockResolvedValueOnce({ access: null, collectionHeld: false });
        for (const presentation of ['tokens', 'billing', 'subscribe'])
          expect((await wallet().getTokenBalance(scope)).presentation).toBe(
            presentation
          );
        summaryCheck
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
        await expect(wallet().getTokenBalance(scope)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      } finally {
        clearBillingConfig();
        headerState.balance.mockReset();
      }
    });
  });
  describe('getPlans', () => {
    it('returns all plans without providerPrices', async () => {
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getPlans();

      expect(result).toHaveLength(mockPlans.length);
      for (const plan of result) {
        expect(plan).not.toHaveProperty('providerPrices');
      }
    });

    it('includes plan metadata (name, description, price, features)', async () => {
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getPlans();

      const freePlan = result.find((p) => p.id === 'free');
      expect(freePlan).toBeDefined();
      expect(freePlan!.name).toBe('Free');
      expect(freePlan!.priceMonthly).toBe(0);
      expect(freePlan!.features.maxMembers).toBe(1);
    });
  });

  // =========================================================================
  // getProviders
  // =========================================================================
  describe('getProviders', () => {
    it('returns empty list when no providers configured', async () => {
      asMock(getEnabledProviders).mockReturnValue([]);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getProviders();

      expect(result).toEqual([]);
    });

    it('returns configured providers', async () => {
      asMock(getEnabledProviders).mockReturnValue([
        { id: 'stripe', name: 'Stripe' },
      ]);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getProviders();

      expect(result).toHaveLength(1);
      expect(result[0]?.id).toBe('stripe');
    });
  });

  // =========================================================================
  // getSubscription
  // =========================================================================
  describe('getSubscription', () => {
    it('throws BAD_REQUEST when no active org is selected', async () => {
      const ctx = createMockCtx({ activeOrganizationId: null });
      const caller = billingRouter.createCaller(ctx as never);

      await expect(caller.getSubscription()).rejects.toThrow(
        'No active organization selected'
      );
    });

    it('returns free plan default when no subscription exists', async () => {
      asMock(getSubscription).mockResolvedValue(null);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getSubscription();

      expect(result).toEqual({ planId: 'free', status: 'active' });
    });

    it('withholds subscription data when the session changes while loading', async () => {
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      asMock(getSubscription).mockResolvedValue(MOCK_SUBSCRIPTION);
      summaryCheck
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
      await expect(
        billingRouter.createCaller(ctx as never).getSubscription()
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(getSubscription).toHaveBeenCalledOnce();
    });
    it('returns existing subscription data', async () => {
      asMock(getSubscription).mockResolvedValue(MOCK_SUBSCRIPTION);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getSubscription();

      expect(result).toMatchObject({
        planId: 'pro',
        status: 'active',
        currentPeriodEnd: MOCK_SUBSCRIPTION.currentPeriodEnd,
      });
      expect(result).not.toHaveProperty('providerCustomerId');
      expect(result).not.toHaveProperty('providerPriceId');
      expect(result).not.toHaveProperty('providerSubscriptionId');
      expect(summaryCheck).toHaveBeenCalledTimes(2);
    });
  });

  // =========================================================================
  // createCheckoutSession
  // =========================================================================
  it.each([
    'createCheckoutSession',
    'renewSubscription',
    'purchaseTokenPack',
  ] as const)(
    'rejects a stale account, price or currency before %s dispatch',
    async (method) => {
      asMock(isBillingEnabled).mockReturnValue(true);
      setBillingConfig({
        mode: 'subscription-tokens',
        tokenPacks: [
          { id: 'bound-pack', name: 'Pack', priceCents: 4900, tokens: 100 },
        ],
      });
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);
      try {
        const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
        ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
        const caller = billingRouter.createCaller(ctx as never);
        const displayed = {
          account: ORG_ID,
          priceCents: 4900,
          currency: 'usd',
        };
        for (const changed of [
          { account: 'another' },
          { currency: 'eur' },
          { priceCents: 4800 },
          { changedBenefit: true },
        ]) {
          const { changedBenefit, ...terms } = changed;
          const quote = { ...displayed, ...terms };
          const request =
            method === 'purchaseTokenPack'
              ? caller.purchaseTokenPack({
                  packId: 'bound-pack',
                  providerId: 'stripe',
                  quote: { ...quote, tokens: changedBenefit ? 101 : 100 },
                })
              : caller[method]({
                  planId: 'pro',
                  interval: 'monthly',
                  providerId: 'stripe',
                  quote: { ...quote, recurring: changedBenefit === true },
                });
          await expect(request).rejects.toMatchObject({
            code: changed.account ? 'FORBIDDEN' : 'CONFLICT',
          });
        }
        expect(MOCK_PROVIDER.createCheckout).not.toHaveBeenCalled();
      } finally {
        clearBillingConfig();
      }
    }
  );

  describe('createCheckoutSession', () => {
    const checkoutInput = {
      planId: 'pro',
      interval: 'monthly' as const,
      providerId: 'stripe',
    };

    it('throws PRECONDITION_FAILED when billing is not configured', async () => {
      asMock(isBillingEnabled).mockReturnValue(false);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      const caller = billingRouter.createCaller(ctx as never);

      await expect(caller.createCheckoutSession(checkoutInput)).rejects.toThrow(
        'Billing is not configured'
      );
    });

    it('throws BAD_REQUEST when provider is unavailable', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue(null);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);

      await expect(caller.createCheckoutSession(checkoutInput)).rejects.toThrow(
        'Payment provider "stripe" is not available'
      );
    });

    it('throws BAD_REQUEST when no active org is selected', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);

      const ctx = createMockCtx({ activeOrganizationId: null });
      const caller = billingRouter.createCaller(ctx as never);

      await expect(caller.createCheckoutSession(checkoutInput)).rejects.toThrow(
        'No active organization selected'
      );
    });

    it('throws FORBIDDEN when user is not org owner/admin', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_REGULAR]);

      const caller = billingRouter.createCaller(ctx as never);

      await expect(caller.createCheckoutSession(checkoutInput)).rejects.toThrow(
        'Only org owners/admins can manage billing'
      );
    });

    it('throws NOT_FOUND when plan does not exist', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);

      const caller = billingRouter.createCaller(ctx as never);

      await expect(
        caller.createCheckoutSession({
          ...checkoutInput,
          planId: 'nonexistent',
        })
      ).rejects.toThrow('Plan not found');
    });

    it('creates a checkout session and returns redirect URL for org owner', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);

      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.createCheckoutSession(checkoutInput);

      expect(result.url).toBe('https://checkout.stripe.com/pay/xxx');
      expect(result.providerId).toBe('stripe');
      expect(MOCK_PROVIDER.createCheckout).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG_ID,
          planId: 'pro',
          interval: 'monthly',
        })
      );
    });

    it('throws BAD_REQUEST when interval is not allowed by provider', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);

      const yearlyOnlyProvider = {
        ...MOCK_PROVIDER,
        config: {
          ...MOCK_PROVIDER.config,
          allowedIntervals: ['yearly' as const],
        },
      };
      asMock(getProvider).mockResolvedValue(yearlyOnlyProvider as never);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);

      await expect(
        caller.createCheckoutSession({ ...checkoutInput, interval: 'monthly' })
      ).rejects.toThrow('only supports yearly billing');
    });

    it('refuses an ineligible discount interval before applying the code or starting provider checkout', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);
      asMock(validateCode).mockResolvedValueOnce({
        valid: false,
        message: 'Discount is not available for this billing interval',
      });

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);

      await expect(
        caller.createCheckoutSession({
          ...checkoutInput,
          interval: 'yearly',
          discountCode: 'SCOPED',
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Discount is not available for this billing interval',
      });
      expect(validateCode).toHaveBeenCalledWith(
        'SCOPED',
        expect.any(String),
        'pro',
        49000,
        'yearly',
        undefined,
        undefined
      );
      expect(applyDiscount).not.toHaveBeenCalled();
      expect(MOCK_PROVIDER.createCheckout).not.toHaveBeenCalled();
    });

    it('refuses a changed displayed discount price before creating a payment checkout', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);
      asMock(validateCode).mockResolvedValueOnce({
        valid: true,
        finalPriceCents: 900,
      });
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);

      await expect(
        caller.createCheckoutSession({
          ...checkoutInput,
          discountCode: 'SCOPED',
          expectedDiscountPriceCents: 800,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('price changed'),
      });
      expect(MOCK_PROVIDER.createCheckout).not.toHaveBeenCalled();
    });

    it('sends the exact price and reservation references without the offer code', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);
      asMock(validateCode).mockResolvedValueOnce({
        valid: true,
        finalPriceCents: 900,
      });
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);

      await caller.createCheckoutSession({
        ...checkoutInput,
        discountCode: 'SCOPED',
        expectedDiscountPriceCents: 900,
      });
      expect(MOCK_PROVIDER.createCheckout).toHaveBeenCalledWith(
        expect.objectContaining({
          finalPriceCents: 900,
          metadata: expect.objectContaining({
            discountUsageId: 'usage-1',
            discountCodeId: 'code-1',
            exactFirstCharge: 'true',
          }),
        })
      );
      expect(MOCK_PROVIDER.createCheckout).not.toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            discountCode: expect.anything(),
          }),
        })
      );
    });

    it('creates checkout for org admin (not just owner)', async () => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([
        { ...MOCK_MEMBER_OWNER, role: 'admin' },
      ]);

      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.createCheckoutSession(checkoutInput);

      expect(result.url).toBeDefined();
    });
  });

  // =========================================================================
  // createPortalSession
  // =========================================================================
  describe('createPortalSession', () => {
    beforeEach(() => asMock(isBillingEnabled).mockReturnValue(true));
    it.each([false, true])(
      'refuses a missing or ordinary membership before initializing a portal provider (%s)',
      async (ordinaryMember) => {
        asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);
        const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
        ctx.db._chains.select.limit.mockResolvedValue(
          ordinaryMember ? [{ ...MOCK_MEMBER_OWNER, role: 'member' }] : []
        );
        const caller = billingRouter.createCaller(ctx as never);
        await expect(
          caller.createPortalSession({ account: ORG_ID, providerId: 'stripe' })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(getProvider).not.toHaveBeenCalled();
        expect(MOCK_PROVIDER.createPortalSession).not.toHaveBeenCalled();
      }
    );
    it('throws PRECONDITION_FAILED when provider has no portal support', async () => {
      asMock(getProvider).mockResolvedValue({
        config: { ...MOCK_PROVIDER.config },
      } as never);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);

      await expect(
        caller.createPortalSession({ account: ORG_ID })
      ).rejects.toThrow('Portal session not supported for this provider');
    });

    it('throws BAD_REQUEST when provider is not found', async () => {
      asMock(getProvider).mockResolvedValue(null);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);

      await expect(
        caller.createPortalSession({ account: ORG_ID })
      ).rejects.toThrow('Payment provider "stripe" is not available');
    });

    it('throws BAD_REQUEST when no active org is selected', async () => {
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);

      const ctx = createMockCtx({ activeOrganizationId: null });
      const caller = billingRouter.createCaller(ctx as never);

      await expect(
        caller.createPortalSession({ account: ORG_ID })
      ).rejects.toThrow('No active organization selected');
    });

    it('returns portal URL for valid org', async () => {
      asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);

      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.createPortalSession({ account: ORG_ID });

      expect(result.url).toBe('https://billing.stripe.com/session/xxx');
      expect(MOCK_PROVIDER.createPortalSession).toHaveBeenCalledWith(
        ORG_ID,
        expect.stringContaining('/account/billing'),
        'cus_123'
      );
    });
  });

  // =========================================================================
  // getStats
  // =========================================================================
  describe('getStats', () => {
    /**
     * Helper: build a select mock for getStats.
     *
     * getStats makes 8 sequential DB calls:
     *  1. planDistribution       (.select.from.where.groupBy)
     *  2. activeSubGroups (MRR)  (.select.from.where.groupBy)
     *  3. trialing count         (.select.from.where)
     *  4. canceled30d count      (.select.from.where)
     *  5. pastDue count          (.select.from.where)
     *  6. unpaid count           (.select.from.where)
     *  7. totalEver count        (.select.from — no where!)
     *  8. activeDiscountCodes    (.select.from.where)
     *  Note: totalRevenue + recentTransactions now come from DI deps, not DB.
     */
    function buildStatsDb(responses: unknown[][]) {
      let callIndex = 0;
      const selectMock = vi.fn().mockImplementation(() => {
        const rows = responses[callIndex] ?? [];
        callIndex++;

        const groupByMock = vi.fn().mockResolvedValue(rows);
        const limitMock = vi.fn().mockResolvedValue(rows);
        const orderByMock = vi.fn().mockReturnValue({ limit: limitMock });

        const makeThenable = () => ({
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve(rows).then(resolve),
          groupBy: groupByMock,
          orderBy: orderByMock,
          limit: limitMock,
        });
        const whereMock = vi.fn().mockImplementation(makeThenable);
        const leftJoinMock = vi
          .fn()
          .mockReturnValue({ orderBy: orderByMock, where: whereMock });

        const fromMock = vi.fn().mockReturnValue({
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve(rows).then(resolve),
          where: whereMock,
          orderBy: orderByMock,
          leftJoin: leftJoinMock,
        });

        return { from: fromMock };
      });

      return {
        transaction: async <T>(run: (tx: object) => Promise<T>) => run({}),
        select: selectMock,
        insert: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      };
    }

    /** Standard 8-response array for getStats with zero values */
    const ZERO_STATS: unknown[][] = [
      [], // 1. planDistribution
      [], // 2. activeSubGroups
      [{ count: 0 }], // 3. trialing
      [{ count: 0 }], // 4. canceled30d
      [{ count: 0 }], // 5. pastDue
      [{ count: 0 }], // 6. unpaid
      [{ count: 0 }], // 7. totalEver
      [{ count: 0 }], // 8. activeDiscountCodes
    ];

    it('returns billing stats with expected shape', async () => {
      const responses = [...ZERO_STATS];
      responses[0] = [
        { planId: 'pro', count: 2 },
        { planId: 'free', count: 5 },
      ];
      responses[1] = [
        {
          planId: 'pro',
          providerId: 'stripe',
          providerPriceId: 'price_pro_monthly',
          count: 2,
        },
      ];
      responses[3] = [{ count: 1 }]; // canceled30d
      responses[7] = [{ count: 3 }]; // activeDiscountCodes

      const db = buildStatsDb(responses);
      const ctx = createMockCtx({ db });
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getStats();

      expect(result).toMatchObject({
        totalActive: 7,
        planDistribution: expect.arrayContaining([
          expect.objectContaining({ planId: 'pro', count: 2 }),
        ]),
        churn: expect.objectContaining({ canceled30d: 1 }),
        recentTransactions: [],
        activeDiscountCodes: 3,
      });
      expect(typeof result.mrr).toBe('number');
    });

    it('calculates MRR correctly for monthly subscribers', async () => {
      const responses = [...ZERO_STATS];
      responses[0] = [{ planId: 'pro', count: 2 }];
      responses[1] = [
        {
          planId: 'pro',
          providerId: 'stripe',
          providerPriceId: 'price_pro_monthly',
          count: 2,
        },
      ];

      const db = buildStatsDb(responses);
      const ctx = createMockCtx({ db });
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getStats();

      expect(result.mrr).toBe(9800); // 2 × 4900 cents
    });

    it('calculates MRR correctly for yearly subscribers (divided by 12)', async () => {
      const responses = [...ZERO_STATS];
      responses[0] = [{ planId: 'pro', count: 1 }];
      responses[1] = [
        {
          planId: 'pro',
          providerId: 'stripe',
          providerPriceId: 'price_pro_yearly',
          count: 1,
        },
      ];

      const db = buildStatsDb(responses);
      const ctx = createMockCtx({ db });
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getStats();

      expect(result.mrr).toBe(Math.round(49000 / 12)); // 4083 cents
    });

    it('uses the recorded quarter for MRR even without a provider price ID', async () => {
      const plan = mockPlans.find((p) => p.id === 'pro');
      if (!plan) throw new Error('Missing synthetic plan');
      Object.assign(plan, { priceQuarterly: 12900 });
      try {
        const responses = [...ZERO_STATS];
        responses[0] = [{ planId: 'pro', count: 2 }];
        responses[1] = [
          {
            planId: 'pro',
            providerId: 'legacy',
            providerPriceId: null,
            interval: 'quarterly',
            count: 2,
          },
        ];
        const caller = billingRouter.createCaller(
          createMockCtx({ db: buildStatsDb(responses) }) as never
        );
        expect((await caller.getStats()).mrr).toBe(8600);
      } finally {
        Reflect.deleteProperty(plan, 'priceQuarterly');
      }
    });
    it('keeps current plan estimates and selected successful payments in their configured currencies', async () => {
      const pro = mockPlans.find((p) => p.id === 'pro');
      if (!pro) throw Error('Missing fixture');
      const euro = {
        ...pro,
        id: 'eur-paid',
        currency: 'EUR',
        priceYearly: 6999,
      };
      mockPlans.push(euro);
      try {
        const responses = [...ZERO_STATS];
        responses[1] = [
          { planId: 'pro', interval: 'monthly', count: 1 },
          { planId: 'eur-paid', interval: 'yearly', count: 2 },
        ];
        const from = '2026-01-01T00:00:00.000Z',
          to = '2026-01-31T23:59:59.999Z';
        const totals = [
          { currency: 'eur', cents: 2200 },
          { currency: 'usd', cents: 1100 },
        ];
        mockBillingDeps.getTransactionRevenue.mockResolvedValueOnce(totals);
        const caller = billingRouter.createCaller(
          createMockCtx({ db: buildStatsDb(responses) }) as never
        );
        expect(await caller.getStats({ from, to })).toMatchObject({
          mrr: null,
          totalRevenue: null,
          revenueByCurrency: totals,
          mrrByCurrency: [
            { currency: 'eur', cents: 1167 },
            { currency: 'usd', cents: 4900 },
          ],
        });
        expect(mockBillingDeps.getTransactionRevenue).toHaveBeenCalledWith(
          'successful',
          from,
          to
        );
        expect(mockBillingDeps.getRecentTransactions).toHaveBeenCalledWith(
          10,
          from,
          to
        );
      } finally {
        mockPlans.pop();
      }
    });
    it('does not cache buyer data or return payment details after a reviewer loses access', async () => {
      const { getStats } = await import('@/core/lib/infra/stats-cache');
      const db = buildStatsDb([...ZERO_STATS]);
      const caller = billingRouter.createCaller(createMockCtx({ db }) as never);
      mockBillingDeps.getRecentTransactions.mockResolvedValueOnce([
        { orgName: 'private buyer' },
      ]);
      checks
        .mockResolvedValueOnce('screen')
        .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
      await expect(caller.getStats()).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      const totals = await vi.mocked(getStats).mock.results.at(-1)?.value;
      expect(totals).toHaveProperty('mrrByCurrency');
      expect(totals).not.toHaveProperty('recentTransactions');
      expect(JSON.stringify(totals)).not.toContain('private buyer');
    });
    it('returns zero MRR when no active subscriptions', async () => {
      const db = buildStatsDb([...ZERO_STATS]);
      const ctx = createMockCtx({ db });
      const caller = billingRouter.createCaller(ctx as never);
      const result = await caller.getStats();

      expect(result.mrr).toBe(0);
      expect(result.totalActive).toBe(0);
    });
  });
  it.each(['checkout', 'renewal', 'pack', 'portal'] as const)(
    'blocks held-account %s before provider side effects',
    async (operation) => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue({
        ...MOCK_PROVIDER,
        config: { ...MOCK_PROVIDER.config, supportsOneTimePayments: true },
      } as never);
      setBillingConfig({
        mode: 'subscription-tokens',
        tokenPacks: [{ id: 'test', name: 'Test', tokens: 10, priceCents: 100 }],
      });
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);
      registerHook('subscriptions.checkout.authorize', (org) => {
        expect(org).toBe(ORG_ID);
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Synthetic financial hold',
        });
      });
      try {
        const input = {
          planId: 'pro',
          interval: 'monthly' as const,
          providerId: 'stripe',
        };
        const request =
          operation === 'portal'
            ? caller.createPortalSession({
                account: ORG_ID,
                providerId: 'stripe',
              })
            : operation === 'pack'
              ? caller.purchaseTokenPack({
                  packId: 'test',
                  providerId: 'stripe',
                })
              : operation === 'renewal'
                ? caller.renewSubscription(input)
                : caller.createCheckoutSession({
                    ...input,
                    discountCode: 'SAVE10',
                  });
        await expect(request).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
        });
        expect(MOCK_PROVIDER.createCheckout).not.toHaveBeenCalled();
        expect(MOCK_PROVIDER.createPortalSession).not.toHaveBeenCalled();
        expect(applyDiscount).not.toHaveBeenCalled();
        await expect(caller.getSubscription()).resolves.toMatchObject({
          planId: 'free',
        });
      } finally {
        clearHooks('subscriptions.checkout.authorize');
        clearBillingConfig();
      }
    }
  );
  it.each(['checkout', 'renewal'] as const)(
    'rejects an unconfigured quarter for %s before payment',
    async (operation) => {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue({
        ...MOCK_PROVIDER,
        config: {
          ...MOCK_PROVIDER.config,
          allowedIntervals: ['monthly', 'quarterly', 'yearly'],
        },
      } as never);
      asMock(getEnabledProviders).mockReturnValue([
        {
          ...MOCK_PROVIDER.config,
          allowedIntervals: ['monthly', 'quarterly', 'yearly'],
        },
      ] as never);
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);
      const input = {
        planId: 'pro',
        interval: 'quarterly' as const,
        providerId: 'stripe',
      };
      await expect(
        operation === 'checkout'
          ? caller.createCheckoutSession(input)
          : caller.renewSubscription(input)
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'This billing interval is not configured for the plan',
      });
      expect(MOCK_PROVIDER.createCheckout).not.toHaveBeenCalled();
    }
  );
  it('passes the explicit quarterly price to checkout', async () => {
    const plan = mockPlans.find((p) => p.id === 'pro');
    if (!plan) throw new Error('Missing synthetic plan');
    Object.assign(plan, { priceQuarterly: 12900 });
    try {
      asMock(isBillingEnabled).mockReturnValue(true);
      asMock(getProvider).mockResolvedValue({
        ...MOCK_PROVIDER,
        config: {
          ...MOCK_PROVIDER.config,
          allowedIntervals: ['monthly', 'quarterly', 'yearly'],
        },
      } as never);
      asMock(getEnabledProviders).mockReturnValue([
        {
          ...MOCK_PROVIDER.config,
          allowedIntervals: ['monthly', 'quarterly', 'yearly'],
        },
      ] as never);
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      await billingRouter.createCaller(ctx as never).createCheckoutSession({
        planId: 'pro',
        interval: 'quarterly',
        providerId: 'stripe',
      });
      expect(MOCK_PROVIDER.createCheckout).toHaveBeenCalledWith(
        expect.objectContaining({
          interval: 'quarterly',
          originalPriceCents: 12900,
        })
      );
    } finally {
      Reflect.deleteProperty(plan, 'priceQuarterly');
    }
  });
  it('validates a quarterly discount against the full quarter price', async () => {
    const plan = mockPlans.find((p) => p.id === 'pro');
    if (!plan) throw new Error('Missing synthetic plan');
    Object.assign(plan, { priceQuarterly: 12900 });
    try {
      const caller = billingRouter.createCaller(
        createMockCtx({ activeOrganizationId: ORG_ID }) as never
      );
      expect(await caller.getPlans()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'pro', priceQuarterly: 12900 }),
        ])
      );
      await caller.applyDiscountCode({
        planId: 'pro',
        code: 'SAVE10',
        interval: 'quarterly',
      });
      expect(validateCode).toHaveBeenCalledWith(
        'SAVE10',
        expect.any(String),
        'pro',
        12900,
        'quarterly',
        { discountTransaction: true }
      );
      expect(applyDiscount).toHaveBeenCalledWith(
        'SAVE10',
        expect.any(String),
        'pro',
        'quarterly',
        undefined,
        { discountTransaction: true }
      );
    } finally {
      Reflect.deleteProperty(plan, 'priceQuarterly');
    }
  });
  it('refuses a scoped discount without a selected interval before recording an application', async () => {
    asMock(applyDiscount).mockClear();
    asMock(validateCode).mockResolvedValueOnce({
      valid: false,
      message: 'This discount code is not available for this billing interval',
    });
    const caller = billingRouter.createCaller(
      createMockCtx({ activeOrganizationId: ORG_ID }) as never
    );
    await expect(
      caller.applyDiscountCode({ planId: 'pro', code: 'SCOPED' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(validateCode).toHaveBeenLastCalledWith(
      'SCOPED',
      expect.any(String),
      'pro',
      expect.any(Number),
      undefined,
      { discountTransaction: true }
    );
    expect(applyDiscount).not.toHaveBeenCalled();
  });
});

describe('checkout currency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearHooks();
    clearBillingConfig();
    asMock(isBillingEnabled).mockReturnValue(true);
    asMock(getEnabledProviders).mockReturnValue([
      MOCK_PROVIDER.config,
    ] as never);
    asMock(getProvider).mockResolvedValue(MOCK_PROVIDER as never);
    MOCK_PROVIDER.createCheckout.mockResolvedValue({
      url: 'https://checkout.example.test/mock',
      providerId: 'stripe',
    });
  });
  it.each(['createCheckoutSession', 'renewSubscription'] as const)(
    'passes configured EUR through %s',
    async (method) => {
      const spy = vi
        .spyOn(mockBillingDeps, 'getPlan')
        .mockImplementation((id) => {
          const plan = mockPlans.find((p) => p.id === id);
          return plan ? { ...plan, currency: 'EUR' } : undefined;
        });
      try {
        const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
        ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
        await billingRouter.createCaller(ctx as never)[method]({
          planId: 'pro',
          interval: 'monthly',
          providerId: 'stripe',
        });
        expect(MOCK_PROVIDER.createCheckout).toHaveBeenCalledWith(
          expect.objectContaining({ currency: 'eur' })
        );
      } finally {
        spy.mockRestore();
      }
    }
  );
  it('rejects malformed configured currency before discount use or checkout', async () => {
    const spy = vi
      .spyOn(mockBillingDeps, 'getPlan')
      .mockImplementation((id) => {
        const plan = mockPlans.find((p) => p.id === id);
        return plan ? { ...plan, currency: 'EURO' } : undefined;
      });
    try {
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      await expect(
        billingRouter.createCaller(ctx as never).createCheckoutSession({
          planId: 'pro',
          interval: 'monthly',
          providerId: 'stripe',
          discountCode: 'TEST',
        })
      ).rejects.toThrow('Invalid payment currency');
      expect(applyDiscount).not.toHaveBeenCalled();
      expect(MOCK_PROVIDER.createCheckout).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it('excludes ambiguous and unsupported token offers before provider access', async () => {
    asMock(isBillingEnabled).mockReturnValue(true);
    const pack = { id: 'p', name: 'Pack', priceCents: 499, tokens: 50 };
    const bad = [
      pack,
      { ...pack, priceCents: 399 },
      { ...pack, id: 'b', currency: 'JPY' },
      { ...pack, id: 'c', tokens: 0 },
      { ...pack, id: 'd', priceCents: 1.25 },
    ];
    const valid = { ...pack, id: 'e' };
    setBillingConfig({ mode: 'tokens', tokenPacks: [...bad, valid] });
    try {
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      const caller = billingRouter.createCaller(ctx as never);
      expect((await caller.getBillingConfig()).tokenPacks).toEqual([valid]);
      for (const item of bad)
        await expect(
          caller.purchaseTokenPack({ packId: item.id, providerId: 'stripe' })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(getProvider).not.toHaveBeenCalled();
      expect(MOCK_PROVIDER.createCheckout).not.toHaveBeenCalled();
    } finally {
      clearBillingConfig();
    }
  });
  it('passes configured EUR for a token pack', async () => {
    setBillingConfig({
      mode: 'subscription-tokens',
      tokenPacks: [
        {
          id: 'eur-pack',
          name: 'Tokens',
          tokens: 1000,
          priceCents: 1499,
          currency: 'EUR',
        },
      ],
    });
    asMock(getProvider).mockResolvedValue({
      ...MOCK_PROVIDER,
      config: { ...MOCK_PROVIDER.config, supportsOneTimePayments: true },
    } as never);
    const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
    ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
    await billingRouter
      .createCaller(ctx as never)
      .purchaseTokenPack({ packId: 'eur-pack', providerId: 'stripe' });
    expect(MOCK_PROVIDER.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'eur', finalPriceCents: 1499 })
    );
  });
  it('passes the one-time pack kind to both pre-provider financial checks', async () => {
    asMock(isBillingEnabled).mockReturnValue(true);
    setBillingConfig({
      mode: 'subscription-tokens',
      tokenPacks: [
        { id: 'safe-pack', name: 'Safe pack', tokens: 10, priceCents: 100 },
      ],
    });
    asMock(getProvider).mockResolvedValue({
      ...MOCK_PROVIDER,
      config: { ...MOCK_PROVIDER.config, supportsOneTimePayments: true },
    } as never);
    const contexts: unknown[] = [];
    registerHook(
      'subscriptions.checkout.authorize',
      (_org, operation, context) => {
        expect(operation).toBe('checkout');
        contexts.push(context?.kind);
      }
    );
    try {
      const ctx = createMockCtx({ activeOrganizationId: ORG_ID });
      ctx.db._chains.select.limit.mockResolvedValue([MOCK_MEMBER_OWNER]);
      await billingRouter
        .createCaller(ctx as never)
        .purchaseTokenPack({ packId: 'safe-pack', providerId: 'stripe' });
      expect(contexts).toEqual([
        BillingCheckoutKind.TOKEN_PACK,
        BillingCheckoutKind.TOKEN_PACK,
      ]);
    } finally {
      clearHooks('subscriptions.checkout.authorize');
    }
  });
});
