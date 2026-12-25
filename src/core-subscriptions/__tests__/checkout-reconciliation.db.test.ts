import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

import { setPaymentsDeps } from '@/core-payments/deps';
import { recordCheckoutAnalyticsOrigin } from '@/core-payments/lib/checkout-analytics-origin';
import {
  bindPurchaseAttribution,
  capturePurchaseAttribution,
  readPurchaseAttribution,
  recordPurchaseAnalyticsConsent,
} from '@/core-payments/lib/purchase-attribution';
import { registerPurchaseAttributionPrivacy } from '@/core-payments/lib/purchase-attribution-privacy';
import {
  type PurchaseDeliverySource,
  type PurchaseDeliveryTransport,
  deliverNextGa4Purchase,
  discoverGa4Purchases,
  maintainGa4PurchaseDeliveries,
} from '@/core-payments/lib/purchase-delivery';
import { purchaseDeliveries } from '@/core-payments/lib/purchase-delivery-record';
import {
  clearPaymentWebhookHandlers,
  dispatchPaymentEvent,
  registerPaymentWebhookHandler,
} from '@/core-payments/lib/webhook-registry';
import { LocalPaymentProvider } from '@/core-payments/testing/local-payment-provider';
import {
  DiscountType,
  type ErasedCheckoutObservation,
} from '@/core-payments/types/payment';
import type { CheckoutAnalyticsOrigin } from '@/core-payments/types/purchase-analytics';
import {
  getSubscriptionsDeps,
  setSubscriptionsDeps,
} from '@/core-subscriptions/deps';
import { setBillingConfig } from '@/core-subscriptions/lib/billing-config';
import { authorizeCheckoutAnalyticsCapture } from '@/core-subscriptions/lib/checkout-analytics-access';
import { readCheckoutPaymentAmounts } from '@/core-subscriptions/lib/checkout-payment-amounts';
import { linkVerifiedActivatedCheckout } from '@/core-subscriptions/lib/checkout-payment-link';
import { subscriptionCheckoutPaymentLinks as links } from '@/core-subscriptions/lib/checkout-payment-link-record';
import { readCorrelatedCheckoutPurchase } from '@/core-subscriptions/lib/checkout-purchase-evidence';
import {
  listCheckoutReviews,
  reconcileCheckout,
} from '@/core-subscriptions/lib/checkout-reconciliation';
import {
  deleteUnusedDiscount,
  listDiscounts,
  lockEditableDiscount,
  requireEditableDiscount,
} from '@/core-subscriptions/lib/discount-administration';
import {
  finalizeUsage,
  getActiveDiscount,
  validateCode,
} from '@/core-subscriptions/lib/discount-service';
import { grantPaidSubscriptionTokens } from '@/core-subscriptions/lib/paid-subscription-grants';
import { assertSubscriptionPeriodPaymentGrant } from '@/core-subscriptions/lib/payment-grant-evidence';
import { finishSubscriptionCheckout } from '@/core-subscriptions/lib/subscription-checkout';
import {
  createSubscriptionCheckout,
  createTokenPackCheckout,
} from '@/core-subscriptions/lib/subscription-checkout';
import {
  eraseSubscriptionCheckoutIdentity,
  exportSubscriptionCheckouts,
} from '@/core-subscriptions/lib/subscription-checkout-privacy';
import { activateSubscription } from '@/core-subscriptions/lib/subscription-service';
import { grantDueSubscriptionTokens } from '@/core-subscriptions/lib/token-grants';
import { handleTokenPackWebhookEvent } from '@/core-subscriptions/lib/token-grants';
import { getTokenBalanceRecord } from '@/core-subscriptions/lib/token-service';
import { handleSubscriptionWebhookEvent } from '@/core-subscriptions/lib/webhook-handler';
import {
  saasDiscountCodes,
  saasDiscountUsages,
  saasSubscriptions,
  saasTokenTransactions,
} from '@/core-subscriptions/schema/subscriptions';
import {
  saasSubscriptionCheckouts as checkouts,
  saasSubscriptionPaymentGrants,
  saasTokenPackReceipts,
} from '@/core-subscriptions/schema/subscriptions';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';
import { CheckoutPaymentStatus } from '@/core-subscriptions/types/checkout';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import {
  clearHooks,
  registerHook,
  runGuard,
} from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';

const plan: PlanDefinition = {
  id: 'pro',
  name: 'Pro',
  description: 'Synthetic',
  providerPrices: {},
  priceMonthly: 900,
  priceYearly: 10800,
  monthlyTokens: 1000,
  features: {
    maxMembers: 1,
    maxStorageMb: 1,
    customDomain: false,
    apiAccess: true,
    prioritySupport: false,
  },
};
const pack = {
  id: 'small',
  name: 'Small',
  tokens: 1000,
  priceCents: 900,
  currency: 'usd',
};
const secret = 'af'.repeat(32);
let processor: LocalPaymentProvider;
function merchant() {
  return new LocalPaymentProvider({
    providerId: 'stripe',
    allowTokenPacks: true,
    merchantOrigin: 'http://127.0.0.1:49999',
    signingSecret: secret,
    periodEnd: (start) => new Date(start.getTime() + 30 * 86400000),
  });
}
beforeEach(() => {
  processor = merchant();
  clearHooks();
  clearPaymentWebhookHandlers();
  setBillingConfig({
    mode: 'subscription-tokens',
    tokenPacks: [pack],
    resetBalanceOnGrant: false,
  });
  setPaymentsDeps({
    getEnabledProviderConfigs: () => [],
    getPlan: (id) => (id === plan.id ? plan : undefined),
    getPlanByProviderPriceId: () => plan,
    getProviderPriceId: () => null,
    resolveOrgId: async (id, userId) => id ?? userId,
    broadcastEvent: () => {},
    handleSubscriptionWebhookEvent,
  });
  setSubscriptionsDeps({
    getPlans: () => [plan],
    getPlan: (id) => (id === plan.id ? plan : undefined),
    getPlanByProviderPriceId: () => plan,
    getProviderPriceId: () => null,
    resolveOrgId: async (id, userId) => id ?? userId,
    sendOrgNotification: () => {},
    enqueueTemplateEmail: async () => {},
    broadcastEvent: () => {},
    getProvider: async (id) => (id === 'stripe' ? processor : null),
    isBillingEnabled: () => false,
    getEnabledProviders: () => [],
    dispatchPaymentEvent,
  });
  registerPaymentWebhookHandler('token_pack', ({ event, providerId }) =>
    handleTokenPackWebhookEvent({ event, providerId })
  );
});
afterAll(async () => {
  clearHooks();
  clearPaymentWebhookHandlers();
  await db.$client.end({ timeout: 5 });
});
async function buyer() {
  const organizationId = crypto.randomUUID(),
    userId = crypto.randomUUID();
  await db.insert(organization).values({
    id: organizationId,
    name: 'Synthetic recovery',
    slug: organizationId,
    createdAt: new Date(),
  });
  return { organizationId, userId, providerId: 'stripe' };
}
type Buyer = Awaited<ReturnType<typeof buyer>>;
async function addBuyerMembership(person: Buyer) {
  await db.insert(user).values({
    id: person.userId,
    name: 'Synthetic checkout buyer',
    email: person.userId + '@example.invalid',
  });
  await db.insert(member).values({
    id: crypto.randomUUID(),
    organizationId: person.organizationId,
    userId: person.userId,
    role: 'owner',
    createdAt: new Date(),
  });
}
async function paymentLink(id: string) {
  const [link] = await db
    .select()
    .from(links)
    .where(eq(links.checkoutId, id))
    .limit(1);
  return link;
}
async function start(
  person: Buyer,
  kind: 'pack' | 'subscription' = 'pack',
  lostResponse = false,
  discountCode?: string,
  analyticsOrigin?: CheckoutAnalyticsOrigin
) {
  let checkoutId = '',
    paymentId = '';
  const create = async (id: string) => {
    checkoutId = id;
    const metadata = { billingCheckoutId: id, userId: person.userId };
    const reply = await processor.createCheckout(
      kind === 'pack'
        ? {
            mode: 'payment',
            finalPriceCents: 900,
            currency: 'usd',
            successUrl: 'http://localhost:3000/account/billing',
            cancelUrl: 'http://localhost:3000/account/billing',
            metadata: {
              ...metadata,
              type: 'token_pack',
              orgId: person.organizationId,
              packId: pack.id,
            },
          }
        : {
            organizationId: person.organizationId,
            planId: plan.id,
            interval: 'monthly',
            successUrl: 'http://localhost:3000/account/billing',
            cancelUrl: 'http://localhost:3000/account/billing',
            metadata,
          }
    );
    paymentId = reply.transactionId;
    if (lostResponse)
      throw new TRPCError({
        code: 'TIMEOUT',
        message: 'Synthetic lost processor response',
      });
    return reply;
  };
  const pending =
    kind === 'pack'
      ? createTokenPackCheckout({ ...person, pack, analyticsOrigin }, create)
      : createSubscriptionCheckout(
          { ...person, planId: plan.id, interval: 'monthly', analyticsOrigin },
          create,
          discountCode ? { code: discountCode } : undefined
        );
  if (lostResponse)
    await expect(pending).rejects.toThrow('lost processor response');
  else await pending;
  return { checkoutId, paymentId };
}
async function row(id: string) {
  const [value] = await db
    .select()
    .from(checkouts)
    .where(eq(checkouts.id, id))
    .limit(1);
  if (!value)
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Synthetic checkout missing',
    });
  return value;
}
const recover = (id: string, providerReference?: string) =>
  reconcileCheckout(
    { id, ...(providerReference && { providerReference }) },
    'system'
  );
async function approve(id: string) {
  return processor.handleWebhook(processor.webhook(id));
}
async function fixedFirstChargeCode(amountCents = 900) {
  const code = crypto.randomUUID().toUpperCase();
  await db.insert(saasDiscountCodes).values({
    code,
    discountType: DiscountType.FIXED_PRICE,
    planSpecificDiscounts: {
      kind: 'plan-intervals-v1',
      plans: {
        [plan.id]: {
          monthly: { type: DiscountType.FIXED_PRICE, value: amountCents },
        },
      },
    },
  });
  return code;
}
async function erasedFirstCharge() {
  const person = await buyer();
  const code = await fixedFirstChargeCode();
  const [discount] = await db
    .update(saasDiscountCodes)
    .set({ maxUses: 1 })
    .where(eq(saasDiscountCodes.code, code))
    .returning({ id: saasDiscountCodes.id });
  if (!discount) throw new Error('Missing fixture discount');
  const attempt = await start(person, 'subscription', false, code);
  const original = await row(attempt.checkoutId);
  if (!original.discountUsageId) throw new Error('Missing fixture reservation');
  await blockUserWrites(db, person.userId);
  await eraseSubscriptionCheckoutIdentity(person.userId);
  const binding = {
    providerReference: attempt.paymentId,
    checkoutId: original.id,
    organizationId: person.organizationId,
    planId: plan.id,
    discountUsageId: original.discountUsageId,
    exactFirstCharge: true,
  };
  const inspect = vi.fn<() => Promise<ErasedCheckoutObservation>>();
  Object.assign(processor, { inspectErasedCheckout: inspect });
  return { person, code, discount, attempt, binding, inspect };
}
it('records a paid erased offer once without dispatch, recovering identity or creating access', async () => {
  const f = await erasedFirstCharge();
  const webhook = await approve(f.attempt.paymentId);
  await expect(
    handleSubscriptionWebhookEvent({ providerId: 'stripe', event: webhook })
  ).rejects.toThrow('ownership or terms');
  await expect(
    activateSubscription(
      {
        organizationId: f.person.organizationId,
        providerId: 'stripe',
        planId: plan.id,
        interval: 'monthly',
        providerCustomerId: 'cus_fixture',
        providerSubscriptionId: 'sub_stale_fixture',
      },
      { checkoutId: f.attempt.checkoutId, ownerId: f.person.userId }
    )
  ).rejects.toThrow('Account writes are blocked');
  const [found] = (
    await listCheckoutReviews({
      page: 1,
      pageSize: 100,
      includeResolved: false,
    })
  ).rows.filter((entry) => entry.id === f.attempt.checkoutId);
  expect(found).toMatchObject({
    erased: true,
    erasedRecoveryAvailable: true,
    organizationName: null,
    organizationId: null,
  });
  const dispatch = vi.fn();
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    dispatchPaymentEvent: dispatch,
  });
  const settled = {
    ...f.binding,
    state: 'accepted' as const,
    interval: 'monthly',
    amountCents: 900,
    currency: 'usd',
    paymentReference: 'in_erased_fixture',
  };
  for (const drift of [
    { checkoutId: crypto.randomUUID() },
    { discountUsageId: crypto.randomUUID() },
    { amountCents: 899 },
    { currency: 'eur' },
  ]) {
    f.inspect.mockResolvedValueOnce({ ...settled, ...drift });
    await expect(recover(f.attempt.checkoutId)).rejects.toThrow(
      /evidence does not match|differs from the erased/
    );
  }
  f.inspect.mockResolvedValue(settled);
  await expect(
    reconcileCheckout({ id: f.attempt.checkoutId }, crypto.randomUUID())
  ).rejects.toThrow();
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    paymentStatus: 'unknown',
  });
  const outcomes = await Promise.all([
    recover(f.attempt.checkoutId),
    recover(f.attempt.checkoutId),
  ]);
  expect(outcomes.filter((outcome) => outcome.applied)).toHaveLength(1);
  expect(outcomes[0]?.checkout).toMatchObject({
    status: 'review',
    paymentStatus: 'accepted',
    allowanceCredited: false,
  });
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    userId: 'erased-checkout-owner',
    checkoutUrl: null,
    subscriptionId: null,
  });
  const [usage] = await db
    .select()
    .from(saasDiscountUsages)
    .where(eq(saasDiscountUsages.id, f.binding.discountUsageId))
    .limit(1);
  expect(usage).toMatchObject({
    usedAt: expect.any(Date),
    userId: 'erased-checkout-owner',
    transactionId: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
  });
  const [code] = await db
    .select()
    .from(saasDiscountCodes)
    .where(eq(saasDiscountCodes.id, f.discount.id))
    .limit(1);
  expect(code?.currentUses).toBe(1);
  const audit = await db
    .select()
    .from(cmsAuditLog)
    .where(eq(cmsAuditLog.entityId, f.attempt.checkoutId))
    .limit(2);
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({
    userId: null,
    action: 'billing.checkout.erased',
    metadata: { actor: 'system', providerId: 'stripe', inspection: 'accepted' },
  });
  expect(JSON.stringify(audit)).not.toContain(f.person.userId);
  expect(JSON.stringify(audit)).not.toContain('in_erased_fixture');
  expect(dispatch).not.toHaveBeenCalled();
  expect(await getTokenBalanceRecord(f.person.organizationId)).toBeNull();
  expect(
    await db
      .select()
      .from(saasSubscriptions)
      .where(eq(saasSubscriptions.organizationId, f.person.organizationId))
      .limit(1)
  ).toEqual([]);
  f.inspect.mockResolvedValueOnce({
    ...settled,
    paymentReference: 'in_different_fixture',
  });
  await expect(recover(f.attempt.checkoutId)).rejects.toThrow(
    'Conflicting processor outcome'
  );
});
it('holds an erased reservation until its original checkout is conclusively closed unpaid', async () => {
  const f = await erasedFirstCharge();
  const second = await buyer();
  f.inspect.mockResolvedValueOnce({ ...f.binding, state: 'unknown' });
  await expect(recover(f.attempt.checkoutId)).resolves.toMatchObject({
    applied: false,
    checkout: { status: 'review', paymentStatus: 'unknown' },
  });
  await expect(start(second, 'subscription', false, f.code)).rejects.toThrow(
    'usage limit'
  );
  await expect(
    recover(f.attempt.checkoutId, 'different-reference')
  ).rejects.toThrow('retained processor reference');
  expect(f.inspect).toHaveBeenCalledTimes(1);
  f.inspect.mockResolvedValue({ ...f.binding, state: 'failed' });
  await expect(recover(f.attempt.checkoutId)).resolves.toMatchObject({
    applied: true,
    checkout: { status: 'failed', paymentStatus: 'failed' },
  });
  await expect(recover(f.attempt.checkoutId)).resolves.toMatchObject({
    applied: false,
  });
  await expect(
    start(second, 'subscription', false, f.code)
  ).resolves.toMatchObject({ checkoutId: expect.any(String) });
  f.inspect.mockResolvedValueOnce({
    ...f.binding,
    state: 'accepted',
    interval: 'monthly',
    amountCents: 900,
    currency: 'usd',
    paymentReference: 'in_late_fixture',
  });
  await expect(recover(f.attempt.checkoutId)).rejects.toThrow(
    'Conflicting processor outcome'
  );
});
it('rolls back a first-charge quote above the regular price before dispatch', async () => {
  const person = await buyer();
  const code = await fixedFirstChargeCode(901);
  const create = vi.fn();
  await expect(
    createSubscriptionCheckout(
      { ...person, planId: plan.id, interval: 'monthly' },
      create,
      { code }
    )
  ).rejects.toThrow('exceeds the configured price');
  expect(create).not.toHaveBeenCalled();
  expect(
    await db
      .select()
      .from(checkouts)
      .where(eq(checkouts.organizationId, person.organizationId))
      .limit(1)
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(saasDiscountUsages)
      .where(eq(saasDiscountUsages.userId, person.userId))
      .limit(1)
  ).toEqual([]);
});
it('holds a scoped first charge without matching evidence, then recovers and counts it once', async () => {
  const person = await buyer();
  const code = await fixedFirstChargeCode();
  const attempt = await start(person, 'subscription', false, code);
  const checkout = await row(attempt.checkoutId);
  expect(checkout).toMatchObject({
    amountCents: 900,
    currency: 'usd',
    paymentStatus: 'unknown',
  });
  expect(checkout.discountUsageId).toBeTruthy();
  const webhook = {
    ...(await approve(attempt.paymentId)),
    providerCheckoutReference: attempt.paymentId,
  };
  const inspect = processor.inspectCheckout.bind(processor);
  const settled = await inspect({ providerReference: attempt.paymentId });
  const receipt = settled.event?.paymentReceipt;
  if (!receipt) throw new Error('Missing fixture receipt');

  for (const paymentReceipt of [
    undefined,
    { ...receipt, amountCents: 899 },
    { ...receipt, currency: 'eur' },
  ]) {
    await expect(
      handleSubscriptionWebhookEvent({
        providerId: 'stripe',
        event: { ...webhook, paymentReceipt },
      })
    ).rejects.toThrow('reserved first-charge quote');
  }
  await expect(
    handleSubscriptionWebhookEvent({
      providerId: 'stripe',
      event: {
        ...webhook,
        paymentReceipt: receipt,
        providerCheckoutReference: 'different-checkout',
      },
    })
  ).rejects.toThrow('processor reference or payment reconciliation');
  const mocked = vi.spyOn(processor, 'inspectCheckout').mockResolvedValue({
    ...settled,
    event: settled.event && {
      ...settled.event,
      paymentReceipt: { ...receipt, amountCents: 901 },
    },
  });
  try {
    await expect(recover(attempt.checkoutId)).rejects.toThrow(
      'reserved first-charge quote'
    );
  } finally {
    mocked.mockRestore();
  }
  expect(await row(attempt.checkoutId)).toMatchObject({
    paymentStatus: 'unknown',
    subscriptionId: null,
  });
  expect(await getTokenBalanceRecord(person.organizationId)).toBeNull();
  expect(
    await db
      .select()
      .from(saasSubscriptions)
      .where(eq(saasSubscriptions.organizationId, person.organizationId))
      .limit(1)
  ).toEqual([]);

  await expect(recover(attempt.checkoutId)).resolves.toMatchObject({
    inspection: 'accepted',
    applied: true,
  });
  await handleSubscriptionWebhookEvent({
    providerId: 'stripe',
    event: { ...webhook, paymentReceipt: receipt },
  });
  expect(await row(attempt.checkoutId)).toMatchObject({
    paymentStatus: 'accepted',
    status: 'fulfilled',
  });
  const [discount] = await db
    .select()
    .from(saasDiscountCodes)
    .where(eq(saasDiscountCodes.code, code))
    .limit(1);
  expect(discount).toMatchObject({ currentUses: 1 });
  if (!discount) throw new Error('Missing fixture discount');
  const usages = await db
    .select()
    .from(saasDiscountUsages)
    .where(eq(saasDiscountUsages.discountCodeId, discount.id))
    .limit(2);
  expect(usages).toHaveLength(1);
  expect(usages[0]?.usedAt).toBeInstanceOf(Date);
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    planBalance: 1000,
  });
});
it('keeps the verified first-charge reference when the create reply arrives with a different reference', async () => {
  const person = await buyer();
  const code = await fixedFirstChargeCode();
  let checkoutId = '';
  let verifiedReference = '';
  await expect(
    createSubscriptionCheckout(
      { ...person, planId: plan.id, interval: 'monthly' },
      async (id) => {
        checkoutId = id;
        const reply = await processor.createCheckout({
          organizationId: person.organizationId,
          planId: plan.id,
          interval: 'monthly',
          successUrl: 'http://localhost:3000/account/billing',
          cancelUrl: 'http://localhost:3000/account/billing',
          metadata: { billingCheckoutId: id, userId: person.userId },
        });
        verifiedReference = reply.transactionId;
        await approve(verifiedReference);
        const accepted = await processor.inspectCheckout({
          providerReference: verifiedReference,
        });
        if (!accepted.event) throw new Error('Missing fixture settlement');
        await handleSubscriptionWebhookEvent({
          providerId: 'stripe',
          event: {
            ...accepted.event,
            providerCheckoutReference: verifiedReference,
          },
        });
        return { ...reply, transactionId: 'different-checkout' };
      },
      { code }
    )
  ).rejects.toThrow('differs from the accepted processor reference');
  expect(await row(checkoutId)).toMatchObject({
    providerReference: verifiedReference,
    status: 'fulfilled',
    paymentStatus: 'accepted',
  });
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    planBalance: 1000,
  });
});
it('lists bounded safe review data with the captured processor reference, excluding merchant credentials', async () => {
  const person = await buyer(),
    attempt = await start(person),
    list = await listCheckoutReviews({
      page: 1,
      pageSize: 100,
      includeResolved: false,
    }),
    found = list.rows.find((x) => x.id === attempt.checkoutId);
  expect(found).toMatchObject({
    providerReference: attempt.paymentId,
    status: 'pending',
    paymentStatus: 'unknown',
    lastInspectionAt: null,
  });
  expect(found).not.toHaveProperty('checkoutUrl');
  expect(found).not.toHaveProperty('userId');
  expect(JSON.stringify(found)).not.toContain('49999');
});
it('keeps a verified unpaid checkout unresolved and blocks another payment', async () => {
  const person = await buyer(),
    attempt = await start(person);
  expect(await recover(attempt.checkoutId)).toMatchObject({
    inspection: 'pending',
    applied: false,
    checkout: { status: 'pending', paymentStatus: 'unknown' },
  });
  expect(await row(attempt.checkoutId)).toMatchObject({
    lastInspectionState: 'pending',
  });
  await expect(start(person)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await getTokenBalanceRecord(person.organizationId)).toBeNull();
});
it('recovers a lost pack callback even while new billing is disabled, and subsequent checks do not credit again', async () => {
  const person = await buyer(),
    attempt = await start(person);
  await approve(attempt.paymentId);
  expect(await recover(attempt.checkoutId)).toMatchObject({
    inspection: 'accepted',
    applied: true,
    checkout: {
      status: 'fulfilled',
      paymentStatus: 'accepted',
      allowanceCredited: true,
    },
  });
  expect(await recover(attempt.checkoutId)).toMatchObject({ applied: false });
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    balance: 1000,
  });
  expect(
    await db
      .select()
      .from(saasTokenPackReceipts)
      .where(eq(saasTokenPackReceipts.organizationId, person.organizationId))
      .limit(10)
  ).toHaveLength(1);
});
it('concurrent operator recovery and a late normal callback share one durable pack credit', async () => {
  const person = await buyer(),
    attempt = await start(person),
    event = await approve(attempt.paymentId);
  await Promise.all([
    recover(attempt.checkoutId),
    recover(attempt.checkoutId),
    handleTokenPackWebhookEvent({ event, providerId: 'stripe' }),
  ]);
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    balance: 1000,
  });
  expect(await row(attempt.checkoutId)).toMatchObject({ status: 'fulfilled' });
});
it('recovers the full refund through the same receipt and keeps refund replay closed', async () => {
  const person = await buyer(),
    attempt = await start(person);
  await approve(attempt.paymentId);
  await recover(attempt.checkoutId);
  await processor.handleWebhook(
    processor.webhook(attempt.paymentId, crypto.randomUUID(), 'refunded')
  );
  expect(await recover(attempt.checkoutId)).toMatchObject({
    inspection: 'refunded',
    applied: true,
    checkout: { status: 'refunded', paymentStatus: 'refunded' },
  });
  expect(await recover(attempt.checkoutId)).toMatchObject({ applied: false });
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    balance: 0,
  });
});
it('propagates credit policy failure and can recover once after process-local state is replaced', async () => {
  const person = await buyer(),
    attempt = await start(person);
  await approve(attempt.paymentId);
  const release = registerHook('subscriptions.tokens.authorize', async () => {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Synthetic account hold',
    });
  });
  await expect(recover(attempt.checkoutId)).rejects.toThrow(
    'Synthetic account hold'
  );
  expect(await row(attempt.checkoutId)).toMatchObject({
    paymentStatus: 'accepted',
    allowanceCredited: false,
    lastInspectionState: 'accepted',
  });
  expect(await getTokenBalanceRecord(person.organizationId)).toBeNull();
  release();
  processor = merchant();
  await recover(attempt.checkoutId);
  await recover(attempt.checkoutId);
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    balance: 1000,
  });
});
it('keeps a failed refund adjustment visible and retries it without a second debit', async () => {
  const person = await buyer(),
    attempt = await start(person);
  await approve(attempt.paymentId);
  await recover(attempt.checkoutId);
  await processor.handleWebhook(
    processor.webhook(attempt.paymentId, crypto.randomUUID(), 'refunded')
  );
  const release = registerHook('subscriptions.tokens.authorize', async () => {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Synthetic account hold',
    });
  });
  await expect(recover(attempt.checkoutId)).rejects.toThrow(
    'Synthetic account hold'
  );
  expect(await row(attempt.checkoutId)).toMatchObject({
    status: 'review',
    paymentStatus: 'refunded',
  });
  release();
  processor = merchant();
  await recover(attempt.checkoutId);
  await recover(attempt.checkoutId);
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    balance: 0,
  });
});
it('leaves an outage unresolved without pretending the processor reported failure', async () => {
  const person = await buyer(),
    attempt = await start(person);
  const mock = vi
    .spyOn(processor, 'inspectCheckout')
    .mockRejectedValueOnce(
      new TRPCError({ code: 'TIMEOUT', message: 'Synthetic processor outage' })
    );
  try {
    await expect(recover(attempt.checkoutId)).rejects.toThrow(
      'Synthetic processor outage'
    );
  } finally {
    mock.mockRestore();
  }
  expect(await row(attempt.checkoutId)).toMatchObject({
    status: 'pending',
    paymentStatus: 'unknown',
    lastInspectionAt: null,
  });
});
it('refuses a changed processor reference before any processor access', async () => {
  const person = await buyer(),
    attempt = await start(person),
    inspect = vi.spyOn(processor, 'inspectCheckout');
  try {
    await expect(
      recover(attempt.checkoutId, crypto.randomUUID())
    ).rejects.toThrow('different processor reference');
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    inspect.mockRestore();
  }
});
it('recovers an ambiguous creation response only after the entered reference is verified against original ownership', async () => {
  const person = await buyer(),
    attempt = await start(person, 'pack', true),
    other = await buyer(),
    foreign = await start(other);
  await approve(attempt.paymentId);
  await approve(foreign.paymentId);
  await expect(recover(attempt.checkoutId, foreign.paymentId)).rejects.toThrow(
    'ownership'
  );
  expect(await row(attempt.checkoutId)).toMatchObject({
    providerReference: null,
    status: 'review',
    lastInspectionAt: null,
  });
  await expect(recover(attempt.checkoutId)).rejects.toThrow(
    'reference is required'
  );
  await recover(attempt.checkoutId, attempt.paymentId);
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    balance: 1000,
  });
  expect(await getTokenBalanceRecord(other.organizationId)).toBeNull();
});
it('rechecks the durable quote after an awaited processor inspection', async () => {
  const person = await buyer(),
    attempt = await start(person);
  await approve(attempt.paymentId);
  const original = processor.inspectCheckout.bind(processor),
    mock = vi
      .spyOn(processor, 'inspectCheckout')
      .mockImplementationOnce(async (request) => {
        const result = await original(request);
        await db
          .update(checkouts)
          .set({ expectedAllowance: 2000 })
          .where(eq(checkouts.id, attempt.checkoutId));
        return result;
      });
  try {
    await expect(recover(attempt.checkoutId)).rejects.toThrow(
      'identity changed'
    );
  } finally {
    mock.mockRestore();
  }
  expect(await getTokenBalanceRecord(person.organizationId)).toBeNull();
});
it('honors erasure fencing that starts while the processor is being inspected', async () => {
  const person = await buyer(),
    attempt = await start(person);
  await approve(attempt.paymentId);
  const original = processor.inspectCheckout.bind(processor),
    mock = vi
      .spyOn(processor, 'inspectCheckout')
      .mockImplementationOnce(async (request) => {
        const result = await original(request);
        await blockUserWrites(db, person.userId);
        return result;
      });
  try {
    await expect(recover(attempt.checkoutId)).rejects.toThrow(
      'writes are blocked'
    );
  } finally {
    mock.mockRestore();
  }
  expect(await row(attempt.checkoutId)).toMatchObject({
    lastInspectionAt: null,
    paymentStatus: 'unknown',
  });
  expect(await getTokenBalanceRecord(person.organizationId)).toBeNull();
});
it('recovers a subscription using the original owned period and a stable processor receipt', async () => {
  const person = await buyer(),
    attempt = await start(person, 'subscription');
  await approve(attempt.paymentId);
  expect(await recover(attempt.checkoutId)).toMatchObject({
    inspection: 'accepted',
    checkout: {
      status: 'fulfilled',
      paymentStatus: 'accepted',
      allowanceCredited: true,
    },
  });
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    planBalance: 1000,
  });
});
it('establishes the original rolling paid receipt before grant fulfilment and remains replay safe', async () => {
  setBillingConfig({
    mode: 'subscription-tokens',
    tokenPacks: [pack],
    resetBalanceOnGrant: false,
    yearlyTokenGrant: 'monthly',
    rollingTokenGrant: {
      days: 30,
      intervals: ['monthly', 'yearly'],
      bucket: 'purchased',
    },
  });
  const person = await buyer(),
    attempt = await start(person, 'subscription');
  await approve(attempt.paymentId);
  await recover(attempt.checkoutId);
  processor = merchant();
  await recover(attempt.checkoutId);
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    balance: 1000,
    planBalance: 0,
  });
  expect(await row(attempt.checkoutId)).toMatchObject({
    status: 'fulfilled',
    allowanceCredited: true,
  });
  expect(await paymentLink(attempt.checkoutId)).toMatchObject({
    checkoutId: attempt.checkoutId,
    organizationId: person.organizationId,
    providerId: 'stripe',
  });
  expect(
    await db
      .select()
      .from(saasSubscriptionPaymentGrants)
      .where(
        eq(saasSubscriptionPaymentGrants.organizationId, person.organizationId)
      )
      .limit(10)
  ).toHaveLength(1);
});
it('never dispatches an accepted result with missing verified money evidence', async () => {
  const person = await buyer(),
    attempt = await start(person);
  await approve(attempt.paymentId);
  const original = processor.inspectCheckout.bind(processor),
    mock = vi
      .spyOn(processor, 'inspectCheckout')
      .mockImplementationOnce(async (request) => {
        const result = await original(request);
        if (result.event) result.event.paymentReceipt = undefined;
        return result;
      });
  try {
    await expect(recover(attempt.checkoutId)).rejects.toThrow(
      'complete stable payment evidence'
    );
  } finally {
    mock.mockRestore();
  }
  expect(await getTokenBalanceRecord(person.organizationId)).toBeNull();
});
it('requires a registered financial dispatcher before contacting the processor', async () => {
  const person = await buyer(),
    attempt = await start(person),
    inspect = vi.spyOn(processor, 'inspectCheckout');
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    dispatchPaymentEvent: undefined,
  });
  try {
    await expect(recover(attempt.checkoutId)).rejects.toThrow(
      'fulfilment is not configured'
    );
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    inspect.mockRestore();
  }
});

it('credits a paid monthly renewal once while excluding it from periodic rolling sweeps', async () => {
  setBillingConfig({
    mode: 'subscription-tokens',
    tokenPacks: [pack],
    resetBalanceOnGrant: false,
    yearlyTokenGrant: 'monthly',
    rollingTokenGrant: { days: 30, intervals: ['yearly'], bucket: 'purchased' },
  });
  const person = await buyer(),
    attempt = await start(person, 'subscription');
  await approve(attempt.paymentId);
  await recover(attempt.checkoutId);
  const inspection = await processor.inspectCheckout({
      providerReference: attempt.paymentId,
    }),
    event = inspection.event;
  if (
    !event?.providerSubscriptionId ||
    !event.planId ||
    !event.interval ||
    !event.periodStart ||
    !event.periodEnd ||
    !event.paymentReceipt
  )
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Missing verified fixture invoice',
    });
  await handleSubscriptionWebhookEvent({
    providerId: 'stripe',
    event: { ...event, type: 'subscription.paid' },
  });
  await expect(
    grantPaidSubscriptionTokens({
      providerId: 'stripe',
      providerSubscriptionId: event.providerSubscriptionId,
      organizationId: person.organizationId,
      planId: event.planId,
      interval: event.interval,
      periodStart: event.periodStart,
      periodEnd: event.periodEnd,
      receipt: event.paymentReceipt,
    })
  ).resolves.toBe(false);
  const checkout = await row(attempt.checkoutId);
  if (!checkout.subscriptionId)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Missing subscription' });
  const [sub] = await db
    .select()
    .from(saasSubscriptions)
    .where(eq(saasSubscriptions.id, checkout.subscriptionId))
    .limit(1);
  if (!sub)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Missing subscription' });
  expect(await grantDueSubscriptionTokens(sub)).toBe(false);
  expect(await getTokenBalanceRecord(person.organizationId)).toMatchObject({
    balance: 1000,
    planBalance: 0,
  });
  expect(checkout).toMatchObject({
    status: 'fulfilled',
    allowanceCredited: true,
  });
  expect(
    await db
      .select()
      .from(saasSubscriptionPaymentGrants)
      .where(
        eq(saasSubscriptionPaymentGrants.organizationId, person.organizationId)
      )
      .limit(10)
  ).toHaveLength(1);
});
async function paidRollingFixture() {
  setBillingConfig({
    mode: 'subscription-tokens',
    tokenPacks: [pack],
    resetBalanceOnGrant: false,
    yearlyTokenGrant: 'monthly',
    rollingTokenGrant: {
      days: 30,
      intervals: ['monthly'],
      bucket: 'purchased',
    },
  });
  const person = await buyer(),
    attempt = await start(person, 'subscription');
  await approve(attempt.paymentId);
  await recover(attempt.checkoutId);
  const checkout = await row(attempt.checkoutId);
  if (!checkout.subscriptionId)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Missing fixture subscription',
    });
  await db
    .update(checkouts)
    .set({ status: 'review', allowanceCredited: false })
    .where(eq(checkouts.id, attempt.checkoutId));
  return { person, attempt, subscriptionId: checkout.subscriptionId };
}
it('requires the durable current-term receipt even if its tokens remain in the wallet', async () => {
  const f = await paidRollingFixture();
  await db
    .delete(saasSubscriptionPaymentGrants)
    .where(
      eq(saasSubscriptionPaymentGrants.organizationId, f.person.organizationId)
    );
  await finishSubscriptionCheckout(
    f.attempt.checkoutId,
    f.person.organizationId,
    f.subscriptionId
  );
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    status: 'review',
    allowanceCredited: false,
  });
  expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
    balance: 1000,
  });
  const [sub] = await db
    .select()
    .from(saasSubscriptions)
    .where(eq(saasSubscriptions.id, f.subscriptionId))
    .limit(1);
  if (!sub)
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Missing fixture subscription',
    });
  await expect(
    db.transaction((tx) => assertSubscriptionPeriodPaymentGrant(tx, sub))
  ).rejects.toThrow(
    'Verified payment for the current subscription term is required'
  );
});
it('propagates broken paid-credit ledger evidence instead of confirming checkout from a receipt alone', async () => {
  const f = await paidRollingFixture(),
    [receipt] = await db
      .select()
      .from(saasSubscriptionPaymentGrants)
      .where(
        eq(
          saasSubscriptionPaymentGrants.organizationId,
          f.person.organizationId
        )
      )
      .limit(1);
  if (!receipt?.ledgerId)
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Missing fixture receipt',
    });
  await db
    .update(saasTokenTransactions)
    .set({
      metadata: { bucket: 'purchased', paymentGrantId: crypto.randomUUID() },
    })
    .where(eq(saasTokenTransactions.id, receipt.ledgerId));
  await expect(
    finishSubscriptionCheckout(
      f.attempt.checkoutId,
      f.person.organizationId,
      f.subscriptionId
    )
  ).rejects.toThrow('ledger evidence needs reconciliation');
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    status: 'review',
    allowanceCredited: false,
  });
});

async function lateInvoiceFixture(activate = true) {
  setBillingConfig({
    mode: 'subscription-tokens',
    resetBalanceOnGrant: false,
    yearlyTokenGrant: 'monthly',
    rollingTokenGrant: { days: 30, intervals: ['yearly'], bucket: 'purchased' },
  });
  const person = await buyer(),
    attempt = await start(person, 'subscription');
  await approve(attempt.paymentId);
  const inspection = await processor.inspectCheckout({
    providerReference: attempt.paymentId,
  });
  if (!inspection.event?.paymentReceipt)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Missing synthetic paid invoice',
    });
  const event = inspection.event,
    notification = vi.fn();
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    sendOrgNotification: notification,
  });
  if (activate) {
    await handleSubscriptionWebhookEvent({
      providerId: 'stripe',
      event: { ...event, paymentReceipt: undefined },
    });
    expect(await row(attempt.checkoutId)).toMatchObject({
      status: 'review',
      allowanceCredited: false,
    });
  }
  return {
    person,
    attempt,
    paid: { ...event, type: 'subscription.paid' as const },
    notification,
  };
}
it('automatically closes an activated rolling checkout when its original paid invoice arrives later', async () => {
  const f = await lateInvoiceFixture();
  await handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid });
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    status: 'fulfilled',
    paymentStatus: 'accepted',
    allowanceCredited: true,
  });
  expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
    balance: 1000,
    planBalance: 0,
  });
  expect(f.notification).toHaveBeenCalledTimes(1);
  expect(await paymentLink(f.attempt.checkoutId)).toMatchObject({
    checkoutId: f.attempt.checkoutId,
    providerId: 'stripe',
  });
});

it('keeps paid invoice retries idempotent across concurrent confirmations without another activation notice', async () => {
  const f = await lateInvoiceFixture();
  await Promise.all(
    [1, 2, 3].map(() =>
      handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid })
    )
  );
  await handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid });
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    status: 'fulfilled',
    allowanceCredited: true,
  });
  expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
    balance: 1000,
  });
  expect(
    await db
      .select()
      .from(saasSubscriptionPaymentGrants)
      .where(
        eq(
          saasSubscriptionPaymentGrants.organizationId,
          f.person.organizationId
        )
      )
      .limit(10)
  ).toHaveLength(1);
  expect(f.notification).toHaveBeenCalledTimes(1);
});
it('retries confirmation after a processor read fails without crediting the paid invoice twice', async () => {
  const f = await lateInvoiceFixture(),
    inspect = vi.spyOn(processor, 'inspectCheckout').mockRejectedValueOnce(
      new TRPCError({
        code: 'TIMEOUT',
        message: 'Synthetic inspection outage',
      })
    );
  try {
    await expect(
      handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid })
    ).rejects.toThrow('inspection outage');
    expect(await row(f.attempt.checkoutId)).toMatchObject({
      status: 'review',
      allowanceCredited: false,
    });
    expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
      balance: 1000,
    });
    await handleSubscriptionWebhookEvent({
      providerId: 'stripe',
      event: f.paid,
    });
    expect(await row(f.attempt.checkoutId)).toMatchObject({
      status: 'fulfilled',
      allowanceCredited: true,
    });
    expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
      balance: 1000,
    });
  } finally {
    inspect.mockRestore();
  }
});
it('preserves receipt rollback and later recovery when the original paid credit is refused', async () => {
  const f = await lateInvoiceFixture();
  registerHook('subscriptions.tokens.authorize', () => {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Synthetic account hold',
    });
  });
  await expect(
    handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid })
  ).rejects.toThrow('account hold');
  expect(
    await db
      .select()
      .from(saasSubscriptionPaymentGrants)
      .where(
        eq(
          saasSubscriptionPaymentGrants.organizationId,
          f.person.organizationId
        )
      )
      .limit(10)
  ).toHaveLength(0);
  expect(await getTokenBalanceRecord(f.person.organizationId)).toBeNull();
  clearHooks();
  await handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid });
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    status: 'fulfilled',
    allowanceCredited: true,
  });
});
it('leaves a later renewal credited without using it to close an older unpaid checkout', async () => {
  const f = await lateInvoiceFixture(),
    checkout = await row(f.attempt.checkoutId),
    start = new Date(Date.now() - 1000),
    end = new Date(start.getTime() + 30 * 86400000);
  if (!checkout.subscriptionId || !f.paid.paymentReceipt)
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Missing synthetic period',
    });
  await db
    .update(saasSubscriptions)
    .set({ currentPeriodStart: start, currentPeriodEnd: end })
    .where(eq(saasSubscriptions.id, checkout.subscriptionId));
  await handleSubscriptionWebhookEvent({
    providerId: 'stripe',
    event: {
      ...f.paid,
      periodStart: start,
      periodEnd: end,
      paymentReceipt: {
        ...f.paid.paymentReceipt,
        reference: 'renewal_' + crypto.randomUUID(),
        paidAt: new Date(),
      },
    },
  });
  expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
    balance: 1000,
  });
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    status: 'review',
    allowanceCredited: false,
  });
  expect(await paymentLink(f.attempt.checkoutId)).toBeUndefined();
});
it('rejects checkout quote drift after the external read while preserving the committed paid receipt for retry', async () => {
  const f = await lateInvoiceFixture(),
    original = processor.inspectCheckout.bind(processor),
    inspect = vi
      .spyOn(processor, 'inspectCheckout')
      .mockImplementationOnce(async (request) => {
        const reply = await original(request);
        await db
          .update(checkouts)
          .set({ expectedAllowance: 2000 })
          .where(eq(checkouts.id, f.attempt.checkoutId));
        return reply;
      });
  try {
    await expect(
      handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid })
    ).rejects.toThrow('identity changed');
    expect(await row(f.attempt.checkoutId)).toMatchObject({
      status: 'review',
      allowanceCredited: false,
      lastInspectionAt: null,
    });
    await db
      .update(checkouts)
      .set({ expectedAllowance: 1000 })
      .where(eq(checkouts.id, f.attempt.checkoutId));
    await handleSubscriptionWebhookEvent({
      providerId: 'stripe',
      event: f.paid,
    });
    expect(await row(f.attempt.checkoutId)).toMatchObject({
      status: 'fulfilled',
      allowanceCredited: true,
    });
    expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
      balance: 1000,
    });
  } finally {
    inspect.mockRestore();
  }
});
it('refuses confirmation if erasure starts during inspection after the paid credit has committed', async () => {
  const f = await lateInvoiceFixture(),
    original = processor.inspectCheckout.bind(processor),
    inspect = vi
      .spyOn(processor, 'inspectCheckout')
      .mockImplementationOnce(async (request) => {
        const reply = await original(request);
        await blockUserWrites(db, f.person.userId);
        return reply;
      });
  try {
    await expect(
      handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid })
    ).rejects.toThrow('writes are blocked');
    expect(await row(f.attempt.checkoutId)).toMatchObject({
      status: 'review',
      allowanceCredited: false,
      lastInspectionAt: null,
    });
    expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
      balance: 1000,
    });
  } finally {
    inspect.mockRestore();
  }
});
it('requires the same native current term after inspection, without reverting a newer subscription period', async () => {
  const f = await lateInvoiceFixture(),
    checkout = await row(f.attempt.checkoutId),
    original = processor.inspectCheckout.bind(processor),
    inspect = vi
      .spyOn(processor, 'inspectCheckout')
      .mockImplementationOnce(async (request) => {
        const reply = await original(request);
        await db
          .update(saasSubscriptions)
          .set({ currentPeriodEnd: new Date(Date.now() + 60 * 86400000) })
          .where(eq(saasSubscriptions.id, checkout.subscriptionId ?? ''));
        return reply;
      });
  try {
    await expect(
      handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid })
    ).rejects.toThrow('subscription changed');
    expect(await row(f.attempt.checkoutId)).toMatchObject({
      status: 'review',
      allowanceCredited: false,
    });
  } finally {
    inspect.mockRestore();
  }
});
it('keeps legacy providers without optional checkout inspection compatible and explicitly unresolved', async () => {
  const f = await lateInvoiceFixture();
  setSubscriptionsDeps({ ...getSubscriptionsDeps(), getProvider: undefined });
  await expect(
    handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid })
  ).resolves.toBeUndefined();
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    status: 'review',
    allowanceCredited: false,
  });
  expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
    balance: 1000,
  });
});
it('supports invoice-before-activation retry without inventing subscription ownership or credit', async () => {
  const f = await lateInvoiceFixture(false);
  await expect(
    handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid })
  ).rejects.toThrow('recorded before payment fulfilment');
  expect(await getTokenBalanceRecord(f.person.organizationId)).toBeNull();
  await handleSubscriptionWebhookEvent({
    providerId: 'stripe',
    event: {
      ...f.paid,
      type: 'subscription.activated',
      paymentReceipt: undefined,
    },
  });
  await handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid });
  expect(await row(f.attempt.checkoutId)).toMatchObject({
    status: 'fulfilled',
    allowanceCredited: true,
  });
  expect(await getTokenBalanceRecord(f.person.organizationId)).toMatchObject({
    balance: 1000,
  });
});

it('reads only an original linked receipt through the caller transaction and retains it privately after erasure', async () => {
  const f = await lateInvoiceFixture();
  await addBuyerMembership(f.person);
  const scope = {
    checkoutId: f.attempt.checkoutId,
    checkoutKind: 'subscription' as const,
    userId: f.person.userId,
    organizationId: f.person.organizationId,
  };
  const read = () =>
    db.transaction((tx) => readCorrelatedCheckoutPurchase(tx, scope));
  expect(await read()).toBeNull();
  await handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid });
  const link = await paymentLink(scope.checkoutId);
  expect(await read()).toMatchObject({
    checkoutId: scope.checkoutId,
    nativePaymentId: link?.paymentGrantId,
    state: 'settled',
  });
  expect(
    await db.transaction((tx) =>
      readCorrelatedCheckoutPurchase(tx, {
        ...scope,
        userId: crypto.randomUUID(),
      })
    )
  ).toBeNull();
  await expect(
    db.transaction(async (tx) => {
      await tx.delete(member).where(eq(member.userId, scope.userId));
      expect(await readCorrelatedCheckoutPurchase(tx, scope)).toBeNull();
      throw new Error('Synthetic membership rollback');
    })
  ).rejects.toThrow('Synthetic membership rollback');
  expect(await read()).not.toBeNull();
  expect(await exportSubscriptionCheckouts(scope.userId)).toEqual([
    expect.objectContaining({
      id: scope.checkoutId,
      nativePaymentId: link?.paymentGrantId,
    }),
  ]);
  await blockUserWrites(db, scope.userId);
  expect(await read()).toBeNull();
  await eraseSubscriptionCheckoutIdentity(scope.userId);
  expect(await exportSubscriptionCheckouts(scope.userId)).toEqual([]);
  expect(await paymentLink(scope.checkoutId)).toEqual(link);
});

it('replays one checkout link and refuses conflicting price evidence, rebinding and raw link edits', async () => {
  const f = await lateInvoiceFixture();
  await handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid });
  const checkout = await row(f.attempt.checkoutId),
    initial = await paymentLink(checkout.id);
  if (
    !initial ||
    !checkout.providerReference ||
    !checkout.subscriptionId ||
    !f.paid.paymentReceipt
  )
    throw new Error('Missing synthetic linked payment');
  const verified = {
    checkoutId: checkout.id,
    organizationId: checkout.organizationId,
    providerId: checkout.providerId,
    providerCheckoutReference: checkout.providerReference,
    subscriptionId: checkout.subscriptionId,
    receipt: f.paid.paymentReceipt,
  };
  expect(
    await linkVerifiedActivatedCheckout(db, checkout.userId, verified)
  ).toEqual({ status: 'existing', nativePaymentId: initial.paymentGrantId });
  await expect(
    linkVerifiedActivatedCheckout(db, checkout.userId, {
      ...verified,
      receipt: { ...verified.receipt, amountCents: 1 },
    })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  const second = {
    ...checkout,
    id: crypto.randomUUID(),
    providerReference: crypto.randomUUID(),
    checkoutUrl: null,
    discountUsageId: null,
  };
  await db.insert(checkouts).values(second);
  await expect(
    linkVerifiedActivatedCheckout(db, checkout.userId, {
      ...verified,
      checkoutId: second.id,
      providerCheckoutReference: second.providerReference,
    })
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await paymentLink(second.id)).toBeUndefined();
  await expect(
    db
      .update(links)
      .set({ receiptSha256: '0'.repeat(64) })
      .where(eq(links.checkoutId, checkout.id))
  ).rejects.toThrow();
  expect(await paymentLink(checkout.id)).toEqual(initial);
});

it('refuses changed receipt bytes even if the same charge and checkout UUIDs remain', async () => {
  const f = await lateInvoiceFixture();
  await addBuyerMembership(f.person);
  await handleSubscriptionWebhookEvent({ providerId: 'stripe', event: f.paid });
  const link = await paymentLink(f.attempt.checkoutId);
  if (!link) throw new Error('Missing synthetic paid link');
  await db
    .update(saasSubscriptionPaymentGrants)
    .set({
      paidAt: sql`${saasSubscriptionPaymentGrants.paidAt} + interval '1 microsecond'`,
    })
    .where(eq(saasSubscriptionPaymentGrants.id, link.paymentGrantId));
  await expect(
    db.transaction((tx) =>
      readCorrelatedCheckoutPurchase(tx, {
        checkoutId: f.attempt.checkoutId,
        checkoutKind: 'subscription',
        userId: f.person.userId,
        organizationId: f.person.organizationId,
      })
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

it('reads an owned native token-pack payment and withholds it once refunded', async () => {
  const person = await buyer();
  await addBuyerMembership(person);
  const attempt = await start(person);
  await approve(attempt.paymentId);
  await recover(attempt.checkoutId);
  const scope = {
    checkoutId: attempt.checkoutId,
    checkoutKind: 'token_pack' as const,
    userId: person.userId,
    organizationId: person.organizationId,
  };
  const read = () =>
    db.transaction((tx) => readCorrelatedCheckoutPurchase(tx, scope));
  expect(await read()).toMatchObject({
    checkoutId: scope.checkoutId,
    kind: 'token_pack',
    state: 'settled',
    receipt: { amountCents: 900 },
  });
  await processor.handleWebhook(
    processor.webhook(attempt.paymentId, crypto.randomUUID(), 'refunded')
  );
  await recover(attempt.checkoutId);
  expect(await read()).toBeNull();
});

async function bindingFixture(
  kind: 'pack' | 'subscription',
  deploymentId = crypto.randomUUID()
) {
  const person = await buyer();
  await addBuyerMembership(person);
  if (kind === 'subscription')
    setBillingConfig({
      mode: 'subscription-tokens',
      tokenPacks: [pack],
      resetBalanceOnGrant: false,
      yearlyTokenGrant: 'monthly',
      rollingTokenGrant: {
        days: 30,
        intervals: ['monthly', 'yearly'],
        bucket: 'purchased',
      },
    });
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    recordCheckoutAnalyticsOrigin,
  });
  const origin = {
    deploymentId,
    siteId: crypto.randomUUID(),
    registeredSiteKey: null,
    requestOrigin: 'http://127.0.0.1:49999',
    measurementId: 'G-TESTBIND',
  };
  const attempt = await start(person, kind, false, undefined, origin);
  const scope = {
    checkoutId: attempt.checkoutId,
    checkoutKind:
      kind === 'pack' ? ('token_pack' as const) : ('subscription' as const),
    userId: person.userId,
    organizationId: person.organizationId,
    deploymentId,
    siteId: origin.siteId,
    measurementId: origin.measurementId,
  };
  const consentScope = {
    userId: scope.userId,
    deploymentId,
    siteId: scope.siteId,
    measurementId: scope.measurementId,
  };
  const policy = {
    version: 'synthetic-binding',
    categories: ['necessary', 'analytics'],
  };
  const consent = await recordPurchaseAnalyticsConsent(db, {
    scope: consentScope,
    commandId: crypto.randomUUID(),
    expectedRevision: null,
    status: 'granted',
    policy,
  });
  const capture = await capturePurchaseAttribution(
    db,
    {
      scope,
      policy,
      consentRevision: consent.revision,
      clientId: '123.456',
      sessionId: String(Math.floor(Date.now() / 1000)),
    },
    authorizeCheckoutAnalyticsCapture
  );
  expect(capture).toMatchObject({ status: 'captured' });
  return {
    scope,
    consentScope,
    consent,
    policy,
    attempt,
    bind: () =>
      bindPurchaseAttribution(
        db,
        { scope, policy },
        readCorrelatedCheckoutPurchase
      ),
    settle: async () => {
      await approve(attempt.paymentId);
      await recover(attempt.checkoutId);
    },
  };
}

it.each(['pack', 'subscription'] as const)(
  'binds only the real native %s charge, with exact replay and withdrawal',
  async (kind) => {
    const f = await bindingFixture(kind);
    expect(await f.bind()).toEqual({
      status: 'skipped',
      reason: 'payment_unavailable',
    });
    await f.settle();
    expect(
      await bindPurchaseAttribution(
        db,
        { scope: f.scope, policy: { ...f.policy, version: 'other' } },
        readCorrelatedCheckoutPurchase
      )
    ).toEqual({ status: 'skipped', reason: 'capture_unavailable' });
    expect(
      await bindPurchaseAttribution(
        db,
        {
          scope: { ...f.scope, siteId: crypto.randomUUID() },
          policy: f.policy,
        },
        readCorrelatedCheckoutPurchase
      )
    ).toEqual({ status: 'skipped', reason: 'origin_unavailable' });
    const results = await Promise.all([f.bind(), f.bind()]);
    expect(results.map((r) => r.status).sort()).toEqual(['bound', 'existing']);
    const evidence = await db.transaction((tx) =>
      readCorrelatedCheckoutPurchase(tx, {
        checkoutId: f.scope.checkoutId,
        checkoutKind: f.scope.checkoutKind,
        organizationId: f.scope.organizationId,
        userId: f.scope.userId,
      })
    );
    const bound = await readPurchaseAttribution(db, f.scope, f.policy);
    expect(bound).toMatchObject({
      nativePaymentId: evidence?.nativePaymentId,
      paymentKind: f.scope.checkoutKind,
    });
    if (kind === 'pack') {
      await processor.handleWebhook(
        processor.webhook(f.attempt.paymentId, crypto.randomUUID(), 'refunded')
      );
      await recover(f.attempt.checkoutId);
      expect(await f.bind()).toEqual({
        status: 'skipped',
        reason: 'payment_unavailable',
      });
    }
    await recordPurchaseAnalyticsConsent(db, {
      scope: f.consentScope,
      policy: f.policy,
      expectedRevision: f.consent.revision,
      commandId: crypto.randomUUID(),
      status: 'denied',
    });
    expect(await f.bind()).toEqual({
      status: 'skipped',
      reason: 'capture_unavailable',
    });
    expect(await readPurchaseAttribution(db, f.scope, f.policy)).toBeNull();
    await blockUserWrites(db, f.scope.userId);
    await expect(f.bind()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  }
);

it('refuses using a charge ID twice and rolls back the second capture binding', async () => {
  const first = await bindingFixture('pack');
  await first.settle();
  const bound = await first.bind();
  if (bound.status !== 'bound')
    throw new Error('Missing synthetic first binding');
  const second = await bindingFixture('pack', first.scope.deploymentId);
  await second.settle();
  await expect(
    bindPurchaseAttribution(
      db,
      { scope: second.scope, policy: second.policy },
      async (tx, scope) => {
        const evidence = await readCorrelatedCheckoutPurchase(tx, scope);
        return evidence
          ? { ...evidence, nativePaymentId: bound.nativePaymentId }
          : null;
      }
    )
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(
    await readPurchaseAttribution(db, second.scope, second.policy)
  ).toMatchObject({ nativePaymentId: null, paymentKind: null });
  expect(await first.bind()).toMatchObject({
    status: 'existing',
    nativePaymentId: bound.nativePaymentId,
  });
});

function deliverySource(
  f: Awaited<ReturnType<typeof bindingFixture>>
): PurchaseDeliverySource {
  return {
    deploymentId: f.scope.deploymentId,
    resolvePolicy: async (origin) =>
      origin.siteId === f.scope.siteId &&
      origin.measurementId === f.scope.measurementId
        ? f.policy
        : null,
    readEvidence: readCorrelatedCheckoutPurchase,
    readAmounts: async () => ({ taxCents: 0, shippingCents: 0 }),
  };
}

async function trackedInvoiceFixture() {
  const f = await bindingFixture('subscription');
  await approve(f.attempt.paymentId);
  const original = processor.inspectCheckout.bind(processor);
  const inspection = await original({ providerReference: f.attempt.paymentId });
  const event = inspection.event;
  const receipt = event?.paymentReceipt;
  if (
    !event ||
    !receipt ||
    !event.planId ||
    !event.interval ||
    !event.providerSubscriptionId ||
    !event.providerCustomerId ||
    !event.periodStart ||
    !event.periodEnd
  )
    throw new Error('Missing synthetic original invoice');
  const providerId = 'stripe';
  const terms = {
    providerId,
    organizationId: f.scope.organizationId,
    planId: event.planId,
    interval: event.interval,
    providerSubscriptionId: event.providerSubscriptionId,
    periodStart: event.periodStart,
    periodEnd: event.periodEnd,
  };
  const paid = {
    ...event,
    type: 'subscription.paid' as const,
    originalCheckoutId: f.attempt.checkoutId,
  };
  const activate = () =>
    handleSubscriptionWebhookEvent({
      providerId,
      event: { ...event, paymentReceipt: undefined },
    });
  const commitNativeSubscription = () =>
    activateSubscription({
      ...terms,
      providerCustomerId: event.providerCustomerId ?? '',
      status: event.status,
    });
  const observe = () =>
    vi
      .spyOn(processor, 'inspectCheckout')
      .mockImplementation(async (request) => {
        const reply = await original(request);
        if (!reply.event) throw new Error('Missing synthetic inspection event');
        return {
          ...reply,
          event: {
            ...reply.event,
            paymentAmounts: {
              reference: receipt.reference,
              currency: receipt.currency,
              amountCents: receipt.amountCents,
              taxCents: 90,
              shippingCents: 0,
            },
          },
        };
      });
  const read = () =>
    db.transaction(async (tx) => {
      const evidence = await readCorrelatedCheckoutPurchase(tx, {
        checkoutId: f.scope.checkoutId,
        checkoutKind: 'subscription',
        userId: f.scope.userId,
        organizationId: f.scope.organizationId,
      });
      return evidence && (await readCheckoutPaymentAmounts(tx, evidence));
    });
  return {
    ...f,
    providerId,
    paid,
    activate,
    commitNativeSubscription,
    observe,
    read,
    primeGrant: () => grantPaidSubscriptionTokens({ ...terms, receipt }),
  };
}

it.each(['before checkout attachment', 'after checkout fulfilment'] as const)(
  'links the verified tracked invoice %s without a duplicate grant',
  async (order) => {
    const f = await trackedInvoiceFixture();
    const checkoutId = f.attempt.checkoutId;
    const deliver = () =>
      handleSubscriptionWebhookEvent({
        providerId: f.providerId,
        event: f.paid,
      });
    if (order === 'before checkout attachment') {
      await expect(deliver()).rejects.toThrow(
        'recorded before payment fulfilment'
      );
      expect(await getTokenBalanceRecord(f.scope.organizationId)).toBeNull();
    }
    const sub = await f.commitNativeSubscription();
    if (order === 'after checkout fulfilment') {
      await f.primeGrant();
      await f.activate();
      expect(await row(checkoutId)).toMatchObject({
        status: 'fulfilled',
        subscriptionId: sub.subscriptionId,
      });
    } else {
      expect(await row(checkoutId)).toMatchObject({
        status: 'pending',
        subscriptionId: null,
      });
    }
    const initial = await row(checkoutId);
    expect(await paymentLink(checkoutId)).toBeUndefined();
    const inspect = f.observe();
    try {
      await deliver();
      const confirmed = await row(checkoutId);
      expect(confirmed).toMatchObject({
        status: 'fulfilled',
        paymentStatus: 'accepted',
        subscriptionId: sub.subscriptionId,
      });
      if (order === 'after checkout fulfilment')
        expect(confirmed).toEqual(initial);
      expect(await f.read()).toEqual({ taxCents: 90, shippingCents: 0 });
      const link = await paymentLink(checkoutId);
      await f.activate();
      await deliver();
      expect(await row(checkoutId)).toMatchObject({
        status: 'fulfilled',
        processedAt: confirmed.processedAt,
        subscriptionId: sub.subscriptionId,
      });
      expect(await paymentLink(checkoutId)).toEqual(link);
      expect(await getTokenBalanceRecord(f.scope.organizationId)).toMatchObject(
        { balance: 1000 }
      );
      expect(inspect).toHaveBeenCalledTimes(1);
    } finally {
      inspect.mockRestore();
    }
  }
);

it('ignores an original-invoice checkout hint owned by a different account', async () => {
  const f = await trackedInvoiceFixture();
  const foreign = await bindingFixture('subscription');
  await f.commitNativeSubscription();
  const inspect = f.observe();
  try {
    await handleSubscriptionWebhookEvent({
      providerId: f.providerId,
      event: { ...f.paid, originalCheckoutId: foreign.attempt.checkoutId },
    });
    expect(inspect).not.toHaveBeenCalled();
    expect(await paymentLink(f.attempt.checkoutId)).toBeUndefined();
    expect(await paymentLink(foreign.attempt.checkoutId)).toBeUndefined();
    expect(await row(foreign.attempt.checkoutId)).toMatchObject({
      status: 'pending',
      subscriptionId: null,
    });
    expect(await getTokenBalanceRecord(f.scope.organizationId)).toMatchObject({
      balance: 1000,
    });
  } finally {
    inspect.mockRestore();
  }
});

it.each(['pack', 'subscription'] as const)(
  'uses committed %s accounting in the delivery worker and withholds incompatible receipts',
  async (kind) => {
    const f = await bindingFixture(kind);
    const original = processor.inspectCheckout.bind(processor);
    const accounting = { taxCents: 90, shippingCents: 30 };
    const inspect = vi
      .spyOn(processor, 'inspectCheckout')
      .mockImplementation(async (input) => {
        const inspected = await original(input);
        const event = inspected.event;
        const receipt = event?.paymentReceipt;
        if (inspected.state !== 'accepted' || !event || !receipt)
          return inspected;
        return {
          ...inspected,
          event: {
            ...event,
            paymentAmounts: {
              reference: receipt.reference,
              currency: receipt.currency,
              amountCents: receipt.amountCents,
              ...accounting,
            },
          },
        };
      });
    try {
      await f.settle();
    } finally {
      inspect.mockRestore();
    }
    const evidence = await db.transaction((tx) =>
      readCorrelatedCheckoutPurchase(tx, {
        checkoutId: f.scope.checkoutId,
        checkoutKind: f.scope.checkoutKind,
        userId: f.scope.userId,
        organizationId: f.scope.organizationId,
      })
    );
    if (!evidence) throw new Error('Missing synthetic native charge');
    expect(
      await db.transaction((tx) => readCheckoutPaymentAmounts(tx, evidence))
    ).toEqual(accounting);
    expect(
      await db.transaction((tx) =>
        readCheckoutPaymentAmounts(tx, {
          ...evidence,
          nativePaymentId: crypto.randomUUID(),
        })
      )
    ).toBeNull();
    const source = {
      ...deliverySource(f),
      readAmounts: readCheckoutPaymentAmounts,
    };
    expect(await discoverGa4Purchases(db, source, null)).toMatchObject({
      queued: 1,
      failed: 0,
    });
    const transport = vi
      .fn<PurchaseDeliveryTransport>()
      .mockResolvedValue('submitted');
    if (kind === 'pack') {
      const verified = await original({
        providerReference: f.attempt.paymentId,
      });
      const event = verified.event;
      if (!event) throw new Error('Missing synthetic pack replay');
      const replay = (taxCents: number) =>
        handleTokenPackWebhookEvent({
          providerId: evidence.providerId,
          event: {
            ...event,
            paymentAmounts: {
              reference: evidence.receipt.reference,
              currency: evidence.receipt.currency,
              amountCents: evidence.receipt.amountCents,
              ...accounting,
              taxCents,
            },
          },
        });
      expect(await replay(90)).toEqual({ credited: false });
      expect(
        await db.transaction((tx) => readCheckoutPaymentAmounts(tx, evidence))
      ).toEqual(accounting);
      expect(await replay(91)).toEqual({ credited: false });
      expect(await replay(90)).toEqual({ credited: false });
      expect(
        await db.transaction((tx) => readCheckoutPaymentAmounts(tx, evidence))
      ).toBeNull();
      expect(await deliverNextGa4Purchase(db, source, transport)).toBe(
        'cancelled'
      );
      expect(transport).not.toHaveBeenCalled();
    } else {
      expect(await deliverNextGa4Purchase(db, source, transport)).toBe(
        'submitted'
      );
      expect(
        transport.mock.calls[0]?.[0].payload.events[0]?.params
      ).toMatchObject({
        tax: 0.9,
        shipping: 0.3,
        value: (evidence.receipt.amountCents - 120) / 100,
      });
    }
  }
);

it('discovers an eligible native charge once and submits it through only one concurrent worker', async () => {
  const f = await bindingFixture('pack');
  const source = deliverySource(f);
  expect(await discoverGa4Purchases(db, source, null)).toMatchObject({
    queued: 0,
    failed: 0,
  });
  await f.settle();
  expect(
    await discoverGa4Purchases(
      db,
      { ...source, readAmounts: async () => null },
      null
    )
  ).toMatchObject({ queued: 0, failed: 0 });
  expect(await discoverGa4Purchases(db, source, null)).toMatchObject({
    queued: 1,
    failed: 0,
  });
  expect(await discoverGa4Purchases(db, source, null)).toMatchObject({
    queued: 0,
    failed: 0,
  });
  const [queued] = await db
    .select()
    .from(purchaseDeliveries)
    .where(eq(purchaseDeliveries.deploymentId, source.deploymentId))
    .limit(1);
  expect(queued).toMatchObject({
    state: 'pending',
    transactionId: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(JSON.stringify(queued)).not.toContain('123.456');
  const transport = vi
    .fn<PurchaseDeliveryTransport>()
    .mockResolvedValue('submitted');
  const states = await Promise.all([
    deliverNextGa4Purchase(db, source, transport),
    deliverNextGa4Purchase(db, source, transport),
  ]);
  expect(states.sort()).toEqual(['empty', 'submitted']);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[0]?.[0]).toMatchObject({
    measurementId: f.scope.measurementId,
    payload: {
      client_id: '123.456',
      events: [
        {
          name: 'purchase',
          params: {
            transaction_id: queued?.transactionId,
            value: 9,
            currency: 'USD',
          },
        },
      ],
    },
  });
});

it('exports linked delivery state and withdraws a queued purchase before any transport call', async () => {
  const f = await bindingFixture('pack');
  const source = deliverySource(f);
  await f.settle();
  expect(await discoverGa4Purchases(db, source, null)).toMatchObject({
    queued: 1,
    failed: 0,
  });
  const unregister = registerPurchaseAttributionPrivacy(db);
  try {
    const bundle: Record<string, unknown> = {};
    await runGuard('user.export', f.scope.userId, bundle);
    expect(bundle.purchaseAnalytics).toMatchObject({
      deliveries: [{ state: 'pending' }],
    });
    await recordPurchaseAnalyticsConsent(db, {
      scope: f.consentScope,
      policy: f.policy,
      expectedRevision: f.consent.revision,
      commandId: crypto.randomUUID(),
      status: 'denied',
    });
    const transport = vi.fn<PurchaseDeliveryTransport>();
    expect(await deliverNextGa4Purchase(db, source, transport)).toBe(
      'cancelled'
    );
    expect(transport).not.toHaveBeenCalled();
    const [detached] = await db
      .select()
      .from(purchaseDeliveries)
      .where(eq(purchaseDeliveries.deploymentId, source.deploymentId))
      .limit(1);
    expect(detached).toMatchObject({ state: 'cancelled', captureId: null });
    const after: Record<string, unknown> = {};
    await runGuard('user.export', f.scope.userId, after);
    expect(after.purchaseAnalytics).toMatchObject({ deliveries: [] });
  } finally {
    unregister();
  }
});

it.each(['refund', 'money', 'policy'] as const)(
  'withholds a queued purchase after a %s change',
  async (change) => {
    const f = await bindingFixture('pack');
    const source = deliverySource(f);
    await f.settle();
    expect(await discoverGa4Purchases(db, source, null)).toMatchObject({
      queued: 1,
    });
    if (change === 'refund') {
      await processor.handleWebhook(
        processor.webhook(f.attempt.paymentId, crypto.randomUUID(), 'refunded')
      );
      await recover(f.attempt.checkoutId);
    } else if (change === 'money') {
      source.readAmounts = async () => ({ taxCents: 1, shippingCents: 0 });
    } else {
      source.resolvePolicy = async () => ({
        ...f.policy,
        version: 'new-policy',
      });
    }
    const transport = vi.fn<PurchaseDeliveryTransport>();
    expect(await deliverNextGa4Purchase(db, source, transport)).toBe(
      'cancelled'
    );
    expect(transport).not.toHaveBeenCalled();
  }
);

it('records an ambiguous transport outcome once and never redelivers it', async () => {
  const f = await bindingFixture('pack');
  const source = deliverySource(f);
  await f.settle();
  expect(await discoverGa4Purchases(db, source, null)).toMatchObject({
    queued: 1,
  });
  const transport = vi
    .fn<PurchaseDeliveryTransport>()
    .mockRejectedValue(new Error('synthetic lost response'));
  expect(await deliverNextGa4Purchase(db, source, transport)).toBe('uncertain');
  expect(await deliverNextGa4Purchase(db, source, transport)).toBe('empty');
  expect(transport).toHaveBeenCalledTimes(1);
});

it('recovers an abandoned durable attempt as uncertain and expires its receipt', async () => {
  const f = await bindingFixture('pack');
  const source = deliverySource(f);
  await f.settle();
  expect(await discoverGa4Purchases(db, source, null)).toMatchObject({
    queued: 1,
  });
  const [abandoned] = await db
    .update(purchaseDeliveries)
    .set({
      state: 'sending',
      attemptId: crypto.randomUUID(),
      attemptStartedAt: new Date(Date.now() - 120_000),
    })
    .where(eq(purchaseDeliveries.deploymentId, source.deploymentId))
    .returning();
  if (!abandoned) throw new Error('Missing synthetic delivery');
  expect(await maintainGa4PurchaseDeliveries(db)).toMatchObject({
    abandoned: 1,
  });
  const transport = vi.fn<PurchaseDeliveryTransport>();
  expect(await deliverNextGa4Purchase(db, source, transport)).toBe('empty');
  expect(transport).not.toHaveBeenCalled();
  const [terminal] = await db
    .select()
    .from(purchaseDeliveries)
    .where(eq(purchaseDeliveries.transactionId, abandoned.transactionId))
    .limit(1);
  expect(terminal).toMatchObject({ state: 'uncertain', attemptId: null });
  expect(
    await maintainGa4PurchaseDeliveries(db, abandoned.expiresAt)
  ).toMatchObject({ expired: expect.any(Number) });
  expect(
    await db
      .select()
      .from(purchaseDeliveries)
      .where(eq(purchaseDeliveries.transactionId, abandoned.transactionId))
      .limit(1)
  ).toEqual([]);
});

it('retries a preflight storage failure after the delay without duplicating a rejected transport', async () => {
  const f = await bindingFixture('pack');
  const source = deliverySource(f);
  await f.settle();
  expect(await discoverGa4Purchases(db, source, null)).toMatchObject({
    queued: 1,
  });
  const reader = source.readEvidence;
  source.readEvidence = async () => {
    throw new Error('synthetic read failure');
  };
  const transport = vi
    .fn<PurchaseDeliveryTransport>()
    .mockResolvedValue('rejected');
  expect(await deliverNextGa4Purchase(db, source, transport)).toBe('pending');
  expect(transport).not.toHaveBeenCalled();
  source.readEvidence = reader;
  expect(await deliverNextGa4Purchase(db, source, transport)).toBe('empty');
  expect(
    await deliverNextGa4Purchase(
      db,
      source,
      transport,
      () => new Date(Date.now() + 31_000)
    )
  ).toBe('rejected');
  expect(await deliverNextGa4Purchase(db, source, transport)).toBe('empty');
  expect(transport).toHaveBeenCalledTimes(1);
});

it('shows legacy plan overrides alongside their fallback and never assigns a removed plan a currency', async () => {
  const code = crypto.randomUUID().toUpperCase();
  await db.insert(saasDiscountCodes).values({
    code,
    discountType: DiscountType.PERCENTAGE,
    discountValue: 15,
    planSpecificDiscounts: {
      [plan.id]: { type: DiscountType.FIXED_PRICE, value: 1250 },
      retired: { type: DiscountType.FIXED_PRICE, value: 700 },
    },
  });
  const offer = (await listDiscounts(db)).find((v) => v.code === code);
  expect(offer?.terms).toHaveLength(3);
  expect(offer?.terms).toEqual(
    expect.arrayContaining([
      {
        plan: plan.id,
        interval: null,
        currency: 'usd',
        rule: { type: DiscountType.FIXED_PRICE, value: 1250 },
      },
      {
        plan: 'retired',
        interval: null,
        currency: null,
        rule: { type: DiscountType.FIXED_PRICE, value: 700 },
      },
      {
        plan: null,
        interval: null,
        currency: null,
        rule: { type: DiscountType.PERCENTAGE, value: 15 },
      },
    ])
  );
});
it('protects externally managed codes and keeps issued discount evidence when the dashboard is stale', async () => {
  const code = await fixedFirstChargeCode();
  const item = (await listDiscounts(db)).find((v) => v.code === code);
  if (!item) throw Error('Missing fixture');
  expect(item).toMatchObject({ managed: false, canDelete: true });
  expect(item.terms).toEqual([
    {
      plan: plan.id,
      interval: 'monthly',
      rule: { type: DiscountType.FIXED_PRICE, value: 900 },
      currency: 'usd',
    },
  ]);
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    managedDiscount: (candidate) => candidate.code === code,
  });
  expect(() => requireEditableDiscount({ code })).toThrow('managed separately');
  expect((await listDiscounts(db)).find((v) => v.id === item.id)).toMatchObject(
    { managed: true, canDelete: false }
  );
  await expect(
    db.transaction((tx) => lockEditableDiscount(tx, item.id))
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(
    db.transaction((tx) => deleteUnusedDiscount(tx, item.id))
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    managedDiscount: undefined,
  });
  await db.transaction((tx) => deleteUnusedDiscount(tx, item.id));
  await expect(
    db.transaction((tx) => deleteUnusedDiscount(tx, item.id))
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const usedCode = await fixedFirstChargeCode();
  const [used] = await db
    .update(saasDiscountCodes)
    .set({ currentUses: 1 })
    .where(eq(saasDiscountCodes.code, usedCode))
    .returning();
  if (!used) throw Error('Missing counted offer');
  await expect(
    db.transaction((tx) => deleteUnusedDiscount(tx, used.id))
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  const pendingCode = await fixedFirstChargeCode();
  const before = (await listDiscounts(db)).find((v) => v.code === pendingCode);
  if (!before) throw Error('Missing reserved offer');
  const person = await buyer();
  const checkout = await start(person, 'subscription', false, pendingCode);
  await expect(
    db.transaction((tx) => deleteUnusedDiscount(tx, before.id))
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(
    (await listDiscounts(db)).find((v) => v.id === before.id)?.canDelete
  ).toBe(false);
  expect((await row(checkout.checkoutId)).discountUsageId).toBeTruthy();
});

it('rolls back a usage claim if the global count cannot be incremented', async () => {
  const person = await buyer();
  const code = await fixedFirstChargeCode();
  const attempt = await start(person, 'subscription', false, code);
  const checkout = await row(attempt.checkoutId);
  if (!checkout.discountUsageId) throw Error('Missing fixture reservation');
  const usageId = checkout.discountUsageId;
  await db
    .update(saasDiscountCodes)
    .set({ currentUses: 1, maxUses: 1 })
    .where(eq(saasDiscountCodes.code, code));
  await db
    .update(checkouts)
    .set({ paymentStatus: CheckoutPaymentStatus.ACCEPTED })
    .where(eq(checkouts.id, checkout.id));
  await expect(
    finalizeUsage(usageId, 'synthetic', checkout.id)
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  const usage = async () =>
    (
      await db
        .select()
        .from(saasDiscountUsages)
        .where(eq(saasDiscountUsages.id, usageId))
        .limit(1)
    )[0];
  expect(await usage()).toMatchObject({ usedAt: null, transactionId: null });
  await db
    .update(saasDiscountCodes)
    .set({ maxUses: 2 })
    .where(eq(saasDiscountCodes.code, code));
  await Promise.all([
    finalizeUsage(usageId, 'synthetic', checkout.id),
    finalizeUsage(usageId, 'synthetic', checkout.id),
  ]);
  expect(await usage()).toMatchObject({
    usedAt: expect.any(Date),
    transactionId: 'synthetic',
  });
  const [updated] = await db
    .select()
    .from(saasDiscountCodes)
    .where(eq(saasDiscountCodes.code, code))
    .limit(1);
  expect(updated?.currentUses).toBe(2);
});

it('protects completed uses and pending reservations from lower admin caps until verified failure', async () => {
  const code = await fixedFirstChargeCode();
  const [item] = await db
    .update(saasDiscountCodes)
    .set({ currentUses: 1, maxUses: 3 })
    .where(eq(saasDiscountCodes.code, code))
    .returning();
  if (!item) throw Error('Missing fixture cap');
  const attempt = await start(await buyer(), 'subscription', false, code);
  const edit = (limit: number) =>
    db.transaction((tx) => lockEditableDiscount(tx, item.id, limit));
  await expect(edit(1)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(edit(2)).resolves.toMatchObject({ id: item.id });
  await db
    .update(checkouts)
    .set({ paymentStatus: CheckoutPaymentStatus.FAILED })
    .where(eq(checkouts.id, attempt.checkoutId));
  await expect(edit(1)).resolves.toMatchObject({ id: item.id });
  await db
    .update(saasDiscountCodes)
    .set({ currentUses: 2 })
    .where(eq(saasDiscountCodes.id, item.id));
  await expect(edit(1)).rejects.toMatchObject({ code: 'CONFLICT' });
});

it.each([false, true])(
  'reserves the final ordinary code slot across buyers and releases a failed payment (override %s)',
  async (override) => {
    const code = crypto.randomUUID().toUpperCase();
    const [offer] = await db
      .insert(saasDiscountCodes)
      .values({
        code,
        discountType: DiscountType.PERCENTAGE,
        discountValue: 20,
        planSpecificDiscounts: override
          ? { [plan.id]: { type: DiscountType.PERCENTAGE, value: 10 } }
          : null,
        maxUses: 1,
      })
      .returning();
    if (!offer) throw Error('Missing fixture offer');
    const buyers = await Promise.all([buyer(), buyer()]);
    const attempts = await Promise.allSettled(
      buyers.map((person) => start(person, 'subscription', false, code))
    );
    expect(attempts.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const winner = attempts.find((result) => result.status === 'fulfilled');
    const loser = attempts.find((result) => result.status === 'rejected');
    if (!winner || !loser) throw Error('Expected one buyer');
    expect(loser.reason).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'This discount code has reached its usage limit',
    });
    const reserved = await row(winner.value.checkoutId);
    expect(reserved.discountUsageId).toBeTruthy();
    expect(await getActiveDiscount(reserved.userId)).toBeNull();
    const countUses = async () =>
      db
        .select()
        .from(saasDiscountUsages)
        .where(eq(saasDiscountUsages.discountCodeId, offer.id))
        .limit(3);
    expect(await countUses()).toHaveLength(1);
    await db
      .update(checkouts)
      .set({ paymentStatus: CheckoutPaymentStatus.FAILED })
      .where(eq(checkouts.id, reserved.id));
    expect(
      await validateCode(code, reserved.userId, plan.id, 900, 'monthly')
    ).toMatchObject({ valid: true, finalPriceCents: override ? 810 : 720 });
    const retry = await start(await buyer(), 'subscription', false, code);
    const retryUsage = (await row(retry.checkoutId)).discountUsageId;
    if (!retryUsage) throw Error('Missing retry binding');
    expect(retryUsage).not.toBe(reserved.discountUsageId);
    await db
      .update(checkouts)
      .set({ paymentStatus: CheckoutPaymentStatus.ACCEPTED })
      .where(eq(checkouts.id, retry.checkoutId));
    await Promise.all(
      [0, 1].map(() => finalizeUsage(retryUsage, 'fixture', retry.checkoutId))
    );
    expect((await countUses()).filter((item) => item.usedAt)).toHaveLength(1);
    await expect(
      start(await buyer(), 'subscription', false, code)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  }
);

it('refuses obsolete staff revisions even when another edit preserves the timestamp and name', async () => {
  const code = crypto.randomUUID().toUpperCase();
  const [item] = await db
    .insert(saasDiscountCodes)
    .values({ code, discountType: DiscountType.PERCENTAGE, discountValue: 20 })
    .returning();
  if (!item) throw Error('Missing fixture');
  const listed = async () =>
    (await listDiscounts(db)).find((v) => v.id === item.id);
  const original = await listed();
  if (!original) throw Error('Missing offer list');
  await db
    .update(saasDiscountCodes)
    .set({ discountValue: 40 })
    .where(eq(saasDiscountCodes.id, item.id));
  await expect(
    db.transaction((tx) =>
      lockEditableDiscount(tx, item.id, undefined, original.revision)
    )
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(
    db.transaction((tx) => deleteUnusedDiscount(tx, item.id, original.revision))
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  const fresh = await listed();
  expect(fresh?.revision).not.toBe(original.revision);
  expect(fresh?.updatedAt).toEqual(item.updatedAt);
  if (!fresh) throw Error('Missing retained code');
  await expect(
    db.transaction((tx) =>
      lockEditableDiscount(tx, item.id, undefined, fresh.revision)
    )
  ).resolves.toMatchObject({ id: item.id });
  await db.transaction((tx) =>
    deleteUnusedDiscount(tx, item.id, fresh.revision)
  );
  expect(await listed()).toBeUndefined();
});

it('does not contact the processor for a previously held checkout and does not mark a migration hold erased', async () => {
  const person = await buyer(),
    attempt = await start(person);
  await blockUserWrites(db, person.userId);
  const inspect = vi.spyOn(processor, 'inspectCheckout');
  try {
    await expect(recover(attempt.checkoutId)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(inspect).not.toHaveBeenCalled();
    const page = await listCheckoutReviews({
      page: 1,
      pageSize: 100,
      includeResolved: false,
    });
    expect(page.rows.find((r) => r.id === attempt.checkoutId)).toMatchObject({
      recoveryBlocked: true,
      erased: false,
    });
    expect(await row(attempt.checkoutId)).toMatchObject({
      lastInspectionAt: null,
      paymentStatus: 'unknown',
    });
  } finally {
    inspect.mockRestore();
  }
});

function failedSession(
  person: Buyer,
  attempt: { checkoutId: string; paymentId: string },
  expired = false
) {
  return handleSubscriptionWebhookEvent({
    providerId: person.providerId,
    event: {
      type: 'payment.failed',
      checkoutPaymentStatus: 'failed',
      organizationId: person.organizationId,
      planId: plan.id,
      providerCheckoutReference: attempt.paymentId,
      providerData: {
        _eventType: expired
          ? 'checkout.session.expired'
          : 'checkout.session.async_payment_failed',
        metadata: {
          billingCheckoutId: attempt.checkoutId,
          userId: person.userId,
        },
      },
    },
  });
}
it('rolls back a foreign checkout reference and notifies once across concurrent payment failures', async () => {
  const person = await buyer(),
    attempt = await start(person, 'subscription'),
    notify = vi.fn();
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    sendOrgNotification: notify,
  });
  const before = await row(attempt.checkoutId);
  await expect(
    failedSession(person, { ...attempt, paymentId: 'other-session' })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(await row(attempt.checkoutId)).toEqual(before);
  await Promise.all(
    Array.from({ length: 4 }, () => failedSession(person, attempt))
  );
  expect(await row(attempt.checkoutId)).toMatchObject({
    status: 'failed',
    paymentStatus: 'failed',
    providerReference: attempt.paymentId,
  });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(
    person.organizationId,
    expect.objectContaining({
      title: 'Checkout incomplete',
      actionUrl: '/account/billing',
    })
  );
});
it('closes an expired unpaid session without a renewal alert', async () => {
  const person = await buyer(),
    attempt = await start(person, 'subscription'),
    notify = vi.fn();
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    sendOrgNotification: notify,
  });
  await failedSession(person, attempt, true);
  expect(await row(attempt.checkoutId)).toMatchObject({
    status: 'failed',
    paymentStatus: 'failed',
  });
  expect(notify).not.toHaveBeenCalled();
});
it('keeps accepted billing evidence unchanged when a delayed checkout failure arrives', async () => {
  const { person, attempt } = await lateInvoiceFixture();
  const notify = vi.fn();
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    sendOrgNotification: notify,
  });
  const before = await row(attempt.checkoutId);
  expect(before.paymentStatus).toBe('accepted');
  await failedSession(person, attempt);
  expect(await row(attempt.checkoutId)).toEqual(before);
  expect(notify).not.toHaveBeenCalled();
});
it('keeps processed trial access with unknown payment state on a delayed expiry', async () => {
  const person = await buyer(),
    attempt = await start(person, 'subscription');
  await db
    .update(checkouts)
    .set({ processedAt: new Date(), status: 'fulfilled' })
    .where(eq(checkouts.id, attempt.checkoutId));
  const before = await row(attempt.checkoutId);
  await failedSession(person, attempt, true);
  expect(await row(attempt.checkoutId)).toEqual(before);
});

it('closes a tracked expired crypto checkout without a payment warning', async () => {
  const person = await buyer(),
    attempt = await start(person, 'subscription'),
    notify = vi.fn();
  await db
    .update(checkouts)
    .set({ providerId: 'nowpayments' })
    .where(eq(checkouts.id, attempt.checkoutId));
  setSubscriptionsDeps({
    ...getSubscriptionsDeps(),
    sendOrgNotification: notify,
  });
  await handleSubscriptionWebhookEvent({
    providerId: 'nowpayments',
    event: {
      type: 'payment.failed',
      checkoutPaymentStatus: 'failed',
      organizationId: person.organizationId,
      planId: plan.id,
      providerCheckoutReference: attempt.paymentId,
      providerData: {
        payment_status: 'expired',
        billingCheckoutId: attempt.checkoutId,
        userId: person.userId,
      },
    },
  });
  expect(await row(attempt.checkoutId)).toMatchObject({
    paymentStatus: 'failed',
  });
  expect(notify).not.toHaveBeenCalled();
});
