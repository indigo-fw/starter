import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebhookEvent } from '@/core-payments/types/payment';
import {
  clearBillingConfig,
  setBillingConfig,
} from '@/core-subscriptions/lib/billing-config';
import { handleSubscriptionWebhookEvent } from '@/core-subscriptions/lib/webhook-handler';

const {
  observeMock,
  activateSubscriptionMock,
  updateSubscriptionMock,
  cancelSubscriptionMock,
  getOrgByProviderSubscriptionMock,
  finalizeUsageMock,
  grantTokensMock,
  sendOrgNotificationMock,
  runHookMock,
  tagSubscriberMock,
  dbRowsRef,
} = vi.hoisted(() => ({
  observeMock: vi.fn(async () => null),
  activateSubscriptionMock: vi.fn(),
  updateSubscriptionMock: vi.fn(),
  cancelSubscriptionMock: vi.fn(),
  getOrgByProviderSubscriptionMock: vi.fn().mockResolvedValue('org-1'),
  finalizeUsageMock: vi.fn(),
  grantTokensMock: vi.fn(),
  sendOrgNotificationMock: vi.fn(),
  runHookMock: vi.fn(),
  tagSubscriberMock: vi.fn(),
  dbRowsRef: { current: [] as Array<Record<string, unknown>> },
}));

// Self-chaining select mock: every builder method returns the chain; `limit`
// resolves to dbRowsRef (used for the user-email and org-owner lookups).
vi.mock('@/core-subscriptions/lib/subscription-checkout', () => ({
  createSubscriptionCheckout: async (
    _params: unknown,
    create: (id: string) => Promise<unknown>
  ) => create('11111111-1111-4111-8111-111111111111'),
  readSubscriptionCheckout: async () => null,
  observeSubscriptionCheckout: observeMock,
  finishSubscriptionCheckout: async () => {},
}));
vi.mock('@/server/db', () => {
  const chain = {
    from: () => chain,
    where: () => chain,
    innerJoin: () => chain,
    limit: () => Promise.resolve(dbRowsRef.current),
  };
  return { db: { select: () => chain } };
});
vi.mock('@/server/db/schema', () => ({ user: {} }));
vi.mock('@/server/db/schema/organization', () => ({ member: {} }));
vi.mock('@/core-subscriptions/lib/app-renewals', () => ({
  keepOneRenewal: async () => {},
}));
vi.mock('@/core-subscriptions/lib/subscription-service', () => ({
  activateSubscription: activateSubscriptionMock,
  updateSubscription: updateSubscriptionMock,
  cancelSubscription: cancelSubscriptionMock,
  getOrgByProviderSubscription: getOrgByProviderSubscriptionMock,
}));
vi.mock('@/core-subscriptions/lib/discount-service', () => ({
  finalizeUsage: finalizeUsageMock,
}));
vi.mock('@/core-subscriptions/lib/token-grants', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/core-subscriptions/lib/token-grants')
  >()),
  grantSubscriptionTokensForOrg: grantTokensMock,
}));
vi.mock('@/core-subscriptions/deps', () => ({
  getSubscriptionsDeps: () => ({
    getPlanByProviderPriceId: (_providerId: string, priceId: string) =>
      ['price_m', 'price_q', 'price_y'].includes(priceId)
        ? {
            id: 'pro',
            name: 'Pro',
            priceMonthly: 4900,
            priceYearly: 49000,
            priceQuarterly: 12900,
            providerPrices: {
              stripe: {
                monthly: 'price_m',
                quarterly: 'price_q',
                yearly: 'price_y',
              },
            },
          }
        : undefined,
    sendOrgNotification: sendOrgNotificationMock,
  }),
}));
vi.mock('@/core/lib/infra/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/core/lib/infra/stats-cache', () => ({ invalidateStats: vi.fn() }));
vi.mock('@/core/lib/module/module-hooks', () => ({ runHook: runHookMock }));
vi.mock('@/core/lib/email-list/index', () => ({
  tagSubscriber: tagSubscriberMock,
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  activateSubscriptionMock.mockResolvedValue({
    subscriptionId: '47a55d59-1903-4302-86e8-680e65b81281',
    created: true,
  });
  updateSubscriptionMock.mockResolvedValue('org-1');
  cancelSubscriptionMock.mockResolvedValue({
    organizationId: 'org-1',
    retained: false,
  });
  dbRowsRef.current = [];
});

describe('subscription.activated', () => {
  const activatedEvent = (
    overrides: Partial<WebhookEvent> = {}
  ): WebhookEvent => ({
    type: 'subscription.activated',
    organizationId: 'org-1',
    planId: 'pro',
    status: 'active',
    providerSubscriptionId: 'sub_1',
    providerCustomerId: 'cus_1',
    providerPriceId: 'price_y',
    periodStart: new Date(),
    periodEnd: new Date(Date.now() + 365 * DAY_MS),
    providerData: { _eventId: 'evt_1' },
    ...overrides,
  });

  it.each([
    { organizationId: undefined },
    { planId: undefined },
    { planId: '   ' },
    { planId: 'different' },
    { providerPriceId: 'unknown' },
    { interval: 'monthly' as const },
    { periodEnd: undefined },
    { periodStart: new Date('invalid') },
    { periodEnd: new Date(0) },
    { status: 'past_due' },
    { status: 'incomplete' },
  ])(
    'refuses incomplete or conflicting activation %o before checkout writes',
    async (changes) => {
      await expect(
        handleSubscriptionWebhookEvent({
          event: activatedEvent(changes),
          providerId: 'stripe',
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(observeMock).not.toHaveBeenCalled();
      expect(activateSubscriptionMock).not.toHaveBeenCalled();
      expect(grantTokensMock).not.toHaveBeenCalled();
      expect(runHookMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    { interval: undefined },
    { providerSubscriptionId: undefined },
    { providerSubscriptionId: ' ' },
    { subscriptionId: 'invalid' },
    { status: 'trialing' },
    {
      paymentReceipt: {
        reference: 'in_bad',
        amountCents: -1,
        currency: 'usd',
        paidAt: new Date(),
      },
    },
  ])(
    'validates paid recovery %o before recording a checkout, access or discount',
    async (changes) => {
      setBillingConfig({
        mode: 'subscription-tokens',
        rollingTokenGrant: { days: 30, intervals: ['yearly'], bucket: 'plan' },
      });
      try {
        await expect(
          handleSubscriptionWebhookEvent({
            providerId: 'stripe',
            event: activatedEvent({
              organizationId: '5356ab2c-30b1-4fa9-8e38-a4a6ffd44b95',
              interval: 'yearly',
              paymentReceipt: {
                reference: 'in_ok',
                amountCents: 500,
                currency: 'usd',
                paidAt: new Date(),
              },
              providerData: { discountUsageId: 'du-1' },
              ...changes,
            }),
          })
        ).rejects.toThrow();
        expect(observeMock).not.toHaveBeenCalled();
        expect(activateSubscriptionMock).not.toHaveBeenCalled();
        expect(finalizeUsageMock).not.toHaveBeenCalled();
        expect(grantTokensMock).not.toHaveBeenCalled();
      } finally {
        clearBillingConfig();
      }
    }
  );

  it.each([null, 'a'.repeat(64)])(
    'carries the local checkout observation %s to the activation lock',
    async (subscriptionRevision) => {
      await handleSubscriptionWebhookEvent({
        providerId: 'stripe',
        event: activatedEvent({
          subscriptionRevision,
          providerData: { subscriptionRevision: 'forged' },
        }),
      });
      expect(activateSubscriptionMock.mock.calls[0]?.[3]).toBe(
        subscriptionRevision
      );
    }
  );

  it('activates with the interval resolved from the yearly price ID and grants tokens', async () => {
    await handleSubscriptionWebhookEvent({
      event: activatedEvent(),
      providerId: 'stripe',
    });

    expect(activateSubscriptionMock).toHaveBeenCalledTimes(1);
    const params = activateSubscriptionMock.mock.calls[0]![0] as {
      interval: string;
      organizationId: string;
    };
    expect(params.interval).toBe('yearly');
    expect(params.organizationId).toBe('org-1');
    expect(grantTokensMock).toHaveBeenCalledWith('org-1', {
      providerId: 'stripe',
      subscriptionId: '47a55d59-1903-4302-86e8-680e65b81281',
    });
    expect(sendOrgNotificationMock).toHaveBeenCalled();
    expect(finalizeUsageMock).not.toHaveBeenCalled();
  });

  it('resolves monthly from the monthly price ID', async () => {
    await handleSubscriptionWebhookEvent({
      event: activatedEvent({
        providerPriceId: 'price_m',
        periodEnd: new Date(Date.now() + 30 * DAY_MS),
      }),
      providerId: 'stripe',
    });
    const params = activateSubscriptionMock.mock.calls[0]![0] as {
      interval: string;
    };
    expect(params.interval).toBe('monthly');
  });

  it('falls back to the period length when there is no price ID (NOWPayments)', async () => {
    await handleSubscriptionWebhookEvent({
      event: activatedEvent({
        providerPriceId: undefined,
        providerSubscriptionId: undefined,
      }),
      providerId: 'nowpayments',
    });
    const params = activateSubscriptionMock.mock.calls[0]![0] as {
      interval: string;
    };
    expect(params.interval).toBe('yearly');
  });

  it('finalizes discount usage and records the affiliate conversion', async () => {
    dbRowsRef.current = [{ email: 'buyer@example.com' }];
    await handleSubscriptionWebhookEvent({
      event: activatedEvent({
        providerData: {
          _eventId: 'evt_1',
          discountUsageId: 'du-1',
          userId: 'user-1',
        },
      }),
      providerId: 'stripe',
    });

    expect(finalizeUsageMock).toHaveBeenCalledWith('du-1', 'sub_1');
    // Yearly price resolved → conversion amount is the yearly plan price
    expect(runHookMock).toHaveBeenCalledWith(
      'payment.conversion',
      'user-1',
      'sub_1',
      49000
    );
    expect(tagSubscriberMock).toHaveBeenCalledWith('buyer@example.com', [
      'pro',
    ]);
  });
});

describe('subscription.updated', () => {
  it('updates the subscription with the resolved interval and grants due tokens', async () => {
    await handleSubscriptionWebhookEvent({
      event: {
        type: 'subscription.updated',
        planId: 'pro',
        status: 'active',
        providerSubscriptionId: 'sub_1',
        providerPriceId: 'price_m',
        periodStart: new Date(),
        periodEnd: new Date(Date.now() + 30 * DAY_MS),
      },
      providerId: 'stripe',
    });

    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      'stripe',
      'sub_1',
      expect.objectContaining({ interval: 'monthly' }),
      'webhook',
      expect.any(Object)
    );
    expect(getOrgByProviderSubscriptionMock).not.toHaveBeenCalled();
    expect(grantTokensMock).toHaveBeenCalledWith('org-1', {
      providerId: 'stripe',
      providerSubscriptionId: 'sub_1',
    });
  });

  it('ignores events without a provider subscription id', async () => {
    await handleSubscriptionWebhookEvent({
      event: { type: 'subscription.updated' },
      providerId: 'stripe',
    });
    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    expect(grantTokensMock).not.toHaveBeenCalled();
  });

  it('refuses an unreconciled paid invoice only when rolling grants depend on it', async () => {
    const event: WebhookEvent = {
      type: 'subscription.updated',
      providerData: { _eventId: 'evt_1', unreconciledPaidInvoice: 'in_1' },
    };
    await handleSubscriptionWebhookEvent({ event, providerId: 'stripe' });
    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    setBillingConfig({
      mode: 'subscription-tokens',
      rollingTokenGrant: { days: 30, intervals: ['yearly'], bucket: 'plan' },
    });
    try {
      await expect(
        handleSubscriptionWebhookEvent({ event, providerId: 'stripe' })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    } finally {
      clearBillingConfig();
    }
    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    expect(grantTokensMock).not.toHaveBeenCalled();
  });
});

describe('subscription.canceled', () => {
  it('cancels, notifies, and tags the owner as churned', async () => {
    dbRowsRef.current = [{ email: 'owner@example.com' }];
    await handleSubscriptionWebhookEvent({
      event: {
        type: 'subscription.canceled',
        providerSubscriptionId: 'sub_1',
        status: 'canceled',
      },
      providerId: 'stripe',
    });

    expect(cancelSubscriptionMock).toHaveBeenCalledWith(
      'stripe',
      'sub_1',
      expect.any(Object)
    );
    expect(sendOrgNotificationMock).toHaveBeenCalled();
    expect(tagSubscriberMock).toHaveBeenCalledWith('owner@example.com', [
      'churned',
    ]);
  });
});

describe('payment.failed', () => {
  it('marks the subscription past_due and notifies the org', async () => {
    await handleSubscriptionWebhookEvent({
      event: {
        type: 'payment.failed',
        providerSubscriptionId: 'sub_1',
        status: 'past_due',
      },
      providerId: 'stripe',
    });

    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      'stripe',
      'sub_1',
      {
        status: 'past_due',
        observedPeriod: { periodStart: undefined, periodEnd: undefined },
      },
      'webhook',
      expect.any(Object)
    );
    expect(sendOrgNotificationMock).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ title: 'Payment failed' })
    );
  });

  it('uses the event organizationId when there is no subscription id (NOWPayments)', async () => {
    await handleSubscriptionWebhookEvent({
      event: { type: 'payment.failed', organizationId: 'org-9' },
      providerId: 'nowpayments',
    });

    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    expect(sendOrgNotificationMock).toHaveBeenCalledWith(
      'org-9',
      expect.objectContaining({ title: 'Payment failed' })
    );
  });
});

it('retains quarterly price, stored dates and conversion amount', async () => {
  const periodStart = new Date('2026-01-31T10:00:00Z'),
    periodEnd = new Date('2026-05-01T10:00:00Z');
  await handleSubscriptionWebhookEvent({
    providerId: 'stripe',
    event: {
      type: 'subscription.activated',
      organizationId: 'org-1',
      planId: 'pro',
      providerPriceId: 'price_q',
      providerSubscriptionId: 'sub_quarter',
      periodStart,
      periodEnd,
      providerData: { userId: 'user-1' },
    },
  });
  expect(activateSubscriptionMock).toHaveBeenCalledWith(
    expect.objectContaining({ interval: 'quarterly', periodStart, periodEnd }),
    undefined,
    'webhook',
    undefined
  );
  expect(runHookMock).toHaveBeenCalledWith(
    'payment.conversion',
    'user-1',
    'sub_quarter',
    12900
  );
});
it('uses explicit recurrence instead of inferring monthly from a short trial', async () => {
  await handleSubscriptionWebhookEvent({
    providerId: 'stripe',
    event: {
      type: 'subscription.updated',
      providerSubscriptionId: 'sub_quarter',
      interval: 'quarterly',
      periodStart: new Date('2026-01-01'),
      periodEnd: new Date('2026-01-04'),
    },
  });
  expect(updateSubscriptionMock).toHaveBeenCalledWith(
    'stripe',
    'sub_quarter',
    expect.objectContaining({ interval: 'quarterly' }),
    'webhook',
    expect.any(Object)
  );
});

it('passes an explicit reconciled local target into ownership-checked activation', async () => {
  const subscriptionId = '5f2c4188-92eb-49db-8727-758907717735';
  await handleSubscriptionWebhookEvent({
    providerId: 'synthetic',
    event: {
      type: 'subscription.activated',
      organizationId: 'org-1',
      subscriptionId,
      planId: 'pro',
      interval: 'monthly',
      periodStart: new Date('2026-01-01Z'),
      periodEnd: new Date('2026-02-01Z'),
    },
  });
  expect(activateSubscriptionMock).toHaveBeenCalledWith(
    expect.objectContaining({
      subscriptionId,
      organizationId: 'org-1',
      providerId: 'synthetic',
    }),
    undefined,
    'webhook',
    undefined
  );
});

it('does not tell a paid-through customer that their plan ended', async () => {
  cancelSubscriptionMock.mockResolvedValueOnce({
    organizationId: 'org-2',
    retained: true,
  });
  await handleSubscriptionWebhookEvent({
    providerId: 'stripe',
    event: { type: 'subscription.canceled', providerSubscriptionId: 'paid' },
  });
  expect(sendOrgNotificationMock).toHaveBeenCalledWith(
    'org-2',
    expect.objectContaining({
      body: expect.stringContaining('end of the paid period'),
    })
  );
  expect(tagSubscriberMock).not.toHaveBeenCalled();
});
it.each([
  'subscription.canceled',
  'subscription.updated',
  'payment.failed',
] as const)(
  'avoids detached side effects on a missing or replayed %s',
  async (type) => {
    cancelSubscriptionMock.mockResolvedValueOnce(null);
    updateSubscriptionMock.mockResolvedValueOnce(null);
    await handleSubscriptionWebhookEvent({
      providerId: 'stripe',
      event: { type, providerSubscriptionId: 'missing' },
    });
    expect(sendOrgNotificationMock).not.toHaveBeenCalled();
    expect(grantTokensMock).not.toHaveBeenCalled();
    expect(tagSubscriberMock).not.toHaveBeenCalled();
    expect(getOrgByProviderSubscriptionMock).not.toHaveBeenCalled();
    cancelSubscriptionMock.mockReset();
    updateSubscriptionMock.mockReset();
  }
);
it('propagates rejected renewal events without granting tokens', async () => {
  updateSubscriptionMock.mockRejectedValueOnce(Error('Stale subscription'));
  await expect(
    handleSubscriptionWebhookEvent({
      providerId: 'stripe',
      event: { type: 'subscription.updated', providerSubscriptionId: 'old' },
    })
  ).rejects.toThrow('Stale subscription');
  expect(grantTokensMock).not.toHaveBeenCalled();
});

it.each([
  'subscription.canceled',
  'subscription.updated',
  'payment.failed',
] as const)(
  'forwards all available identity evidence for %s and stops on conflict',
  async (type) => {
    const target = {
      providerCustomerId: 'customer',
      organizationId: 'org',
      subscriptionId: crypto.randomUUID(),
    };
    const cancellation = type === 'subscription.canceled';
    const operation = cancellation
      ? cancelSubscriptionMock
      : updateSubscriptionMock;
    operation.mockRejectedValueOnce(Error('Conflict'));
    await expect(
      handleSubscriptionWebhookEvent({
        providerId: 'stripe',
        event: { ...target, type, providerSubscriptionId: 'ref' },
      })
    ).rejects.toThrow('Conflict');
    expect(operation.mock.calls[0]?.at(-1)).toEqual(target);
    expect(sendOrgNotificationMock).not.toHaveBeenCalled();
    expect(grantTokensMock).not.toHaveBeenCalled();
    expect(tagSubscriberMock).not.toHaveBeenCalled();
  }
);
it('does not guess which owner to mark as churned on a shared account', async () => {
  dbRowsRef.current = [
    { email: 'one@example.test' },
    { email: 'two@example.test' },
  ];
  await handleSubscriptionWebhookEvent({
    providerId: 'stripe',
    event: { type: 'subscription.canceled', providerSubscriptionId: 'shared' },
  });
  expect(tagSubscriberMock).not.toHaveBeenCalled();
  expect(sendOrgNotificationMock).toHaveBeenCalledTimes(1);
});

it('does not send a renewal alert on a failed checkout with no owned transition', async () => {
  await handleSubscriptionWebhookEvent({
    providerId: 'stripe',
    event: {
      type: 'payment.failed',
      checkoutPaymentStatus: 'failed',
      organizationId: 'org',
    },
  });
  expect(updateSubscriptionMock).not.toHaveBeenCalled();
  expect(sendOrgNotificationMock).not.toHaveBeenCalled();
});

it.each(['subscription.updated', 'payment.failed'] as const)(
  'checks the local revision for %s before grants or notifications',
  async (type) => {
    const subscriptionRevision = '1'.repeat(64);
    updateSubscriptionMock.mockRejectedValueOnce(
      Error('Changed while fetching')
    );
    await expect(
      handleSubscriptionWebhookEvent({
        providerId: 'stripe',
        event: {
          type,
          providerSubscriptionId: 'sub_late',
          subscriptionRevision,
        },
      })
    ).rejects.toThrow('Changed while fetching');
    expect(updateSubscriptionMock.mock.calls[0]?.at(-1)).toMatchObject({
      revision: subscriptionRevision,
    });
    expect(grantTokensMock).not.toHaveBeenCalled();
    expect(sendOrgNotificationMock).not.toHaveBeenCalled();
  }
);
