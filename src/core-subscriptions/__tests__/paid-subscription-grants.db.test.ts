import { TRPCError } from '@trpc/server';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setSubscriptionsDeps } from '@/core-subscriptions/deps';
import {
  clearBillingConfig,
  setBillingConfig,
} from '@/core-subscriptions/lib/billing-config';
import {
  type PaidSubscriptionInput,
  grantPaidSubscriptionTokens,
} from '@/core-subscriptions/lib/paid-subscription-grants';
import { grantDueSubscriptionTokens } from '@/core-subscriptions/lib/token-grants';
import { getTokenBalance } from '@/core-subscriptions/lib/token-service';
import { handleSubscriptionWebhookEvent } from '@/core-subscriptions/lib/webhook-handler';
import {
  saasSubscriptionPaymentGrants,
  saasSubscriptions,
  saasTokenTransactions,
} from '@/core-subscriptions/schema/subscriptions';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { clearHooks, registerHook } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';
import { organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const DAY = 86400000;
const orgs: string[] = [];
const plan: PlanDefinition = {
  id: 'pro',
  name: 'Pro',
  description: 'test',
  providerPrices: {},
  priceMonthly: 100,
  priceYearly: 1200,
  monthlyTokens: 1000,
  features: {
    maxMembers: 1,
    maxStorageMb: 1,
    customDomain: false,
    apiAccess: true,
    prioritySupport: false,
  },
};
let allowance = 1000;
beforeEach(() => {
  clearHooks();
  allowance = 1000;
  setSubscriptionsDeps({
    getPlans: () => [plan],
    getPlan: () => ({ ...plan, monthlyTokens: allowance }),
    getPlanByProviderPriceId: () => plan,
    getProviderPriceId: () => null,
    resolveOrgId: async (id, userId) => id ?? userId,
    sendOrgNotification: () => {},
    enqueueTemplateEmail: async () => {},
    broadcastEvent: () => {},
  });
  setBillingConfig({
    mode: 'subscription-tokens',
    rollingTokenGrant: {
      days: 30,
      intervals: ['quarterly', 'yearly'],
      bucket: 'purchased',
    },
  });
});
afterEach(async () => {
  clearHooks();
  clearBillingConfig();
  if (orgs.length)
    await db
      .delete(organization)
      .where(inArray(organization.id, orgs.splice(0)));
});

async function fixture(interval: 'monthly' | 'quarterly' = 'monthly') {
  const orgId = crypto.randomUUID(),
    subId = crypto.randomUUID();
  orgs.push(orgId);
  await db.insert(organization).values({
    id: orgId,
    name: 'Payment grant fixture',
    slug: orgId,
    createdAt: new Date(),
  });
  const input: PaidSubscriptionInput = {
    organizationId: orgId,
    providerId: 'synthetic',
    providerSubscriptionId: 'sub_' + subId,
    planId: 'pro',
    interval,
    periodStart: new Date(Date.now() - 40 * DAY),
    periodEnd: new Date(Date.now() + 50 * DAY),
    receipt: {
      reference: 'invoice_' + crypto.randomUUID(),
      amountCents: 100,
      currency: 'USD',
      paidAt: new Date(),
    },
  };
  await db.insert(saasSubscriptions).values({
    id: subId,
    organizationId: orgId,
    providerId: input.providerId,
    providerSubscriptionId: input.providerSubscriptionId,
    providerCustomerId: 'synthetic',
    planId: input.planId,
    interval,
    status: 'active',
    currentPeriodStart: input.periodStart,
    currentPeriodEnd: input.periodEnd,
  });
  return { orgId, subId, input };
}
async function sub(id: string) {
  const [row] = await db
    .select()
    .from(saasSubscriptions)
    .where(eq(saasSubscriptions.id, id))
    .limit(1);
  if (!row) throw new Error('Missing fixture');
  return row;
}
async function receipts(orgId: string) {
  return db
    .select()
    .from(saasSubscriptionPaymentGrants)
    .where(eq(saasSubscriptionPaymentGrants.organizationId, orgId))
    .limit(10);
}

describe('durable paid subscription grants', () => {
  it('credits once under concurrent delivery, with permanent tokens and a bound ledger', async () => {
    const f = await fixture();
    const results = await Promise.all([
      grantPaidSubscriptionTokens(f.input),
      grantPaidSubscriptionTokens(f.input),
      grantPaidSubscriptionTokens(f.input),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await getTokenBalance(f.orgId)).toBe(1000);
    const rows = await receipts(f.orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tokenAmount: 1000,
      tokenBucket: 'purchased',
      currency: 'usd',
      amountCents: 100,
    });
    expect(rows[0]?.ledgerId).toBeTruthy();
  });
  it('deduplicates distinct webhook delivery events for the same paid invoice', async () => {
    const f = await fixture();
    for (const delivery of ['invoice.paid', 'invoice.payment_succeeded']) {
      await handleSubscriptionWebhookEvent({
        providerId: f.input.providerId,
        event: {
          type: 'subscription.paid',
          organizationId: f.orgId,
          providerSubscriptionId: f.input.providerSubscriptionId,
          planId: f.input.planId,
          interval: f.input.interval,
          periodStart: f.input.periodStart,
          periodEnd: f.input.periodEnd,
          paymentReceipt: f.input.receipt,
          providerData: { _eventId: delivery },
        },
      });
    }
    expect(await getTokenBalance(f.orgId)).toBe(1000);
    expect(await receipts(f.orgId)).toHaveLength(1);
  });
  it('keeps the original credited allowance when configuration changes before replay', async () => {
    const f = await fixture();
    await grantPaidSubscriptionTokens(f.input);
    allowance = 5000;
    await db
      .update(saasSubscriptions)
      .set({ status: 'canceled' })
      .where(eq(saasSubscriptions.id, f.subId));
    expect(await grantPaidSubscriptionTokens(f.input)).toBe(false);
    expect(await getTokenBalance(f.orgId)).toBe(1000);
  });
  it('rejects another account claiming the same provider receipt', async () => {
    const a = await fixture(),
      b = await fixture();
    await grantPaidSubscriptionTokens(a.input);
    await expect(
      grantPaidSubscriptionTokens({ ...b.input, receipt: a.input.receipt })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await getTokenBalance(b.orgId)).toBe(0);
    expect(await receipts(b.orgId)).toHaveLength(0);
  });
  it.each(['amount', 'currency', 'period', 'plan'] as const)(
    'rejects changed %s evidence on replay',
    async (change) => {
      const f = await fixture();
      await grantPaidSubscriptionTokens(f.input);
      const altered = { ...f.input, receipt: { ...f.input.receipt } };
      if (change === 'amount') altered.receipt.amountCents++;
      if (change === 'currency') altered.receipt.currency = 'EUR';
      if (change === 'period')
        altered.periodEnd = new Date(altered.periodEnd.getTime() + DAY);
      if (change === 'plan') altered.planId = 'different';
      await expect(grantPaidSubscriptionTokens(altered)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(await getTokenBalance(f.orgId)).toBe(1000);
    }
  );
  it('does not accept a receipt for the wrong provider or unresolved paid period', async () => {
    const f = await fixture();
    await expect(
      grantPaidSubscriptionTokens({ ...f.input, providerId: 'different' })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(
      grantPaidSubscriptionTokens({
        ...f.input,
        periodEnd: new Date(f.input.periodEnd.getTime() + DAY),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await receipts(f.orgId)).toHaveLength(0);
  });
  it('rolls back the receipt when the credit is denied, then safely retries', async () => {
    const f = await fixture();
    registerHook('subscriptions.tokens.authorize', () => {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Financial hold',
      });
    });
    await expect(grantPaidSubscriptionTokens(f.input)).rejects.toThrow(
      'Financial hold'
    );
    expect(await receipts(f.orgId)).toHaveLength(0);
    expect(await getTokenBalance(f.orgId)).toBe(0);
    clearHooks();
    expect(await grantPaidSubscriptionTokens(f.input)).toBe(true);
  });
  it('requires reconciliation if a receipt has lost its credit evidence', async () => {
    const f = await fixture('quarterly');
    await grantPaidSubscriptionTokens(f.input);
    await db
      .delete(saasTokenTransactions)
      .where(eq(saasTokenTransactions.organizationId, f.orgId));
    await expect(grantPaidSubscriptionTokens(f.input)).rejects.toThrow(
      'ledger evidence needs reconciliation'
    );
    await expect(
      grantDueSubscriptionTokens(await sub(f.subId))
    ).rejects.toThrow('ledger evidence needs reconciliation');
    expect(await getTokenBalance(f.orgId)).toBe(1000);
  });
  it('never lets the periodic scheduler race ahead of the initial paid credit', async () => {
    const f = await fixture('quarterly');
    const snapshot = await sub(f.subId);
    expect(await grantDueSubscriptionTokens(snapshot)).toBe(false);
    await Promise.all([
      grantDueSubscriptionTokens(snapshot),
      grantPaidSubscriptionTokens(f.input),
      grantDueSubscriptionTokens(snapshot),
    ]);
    expect(await getTokenBalance(f.orgId)).toBe(1000);
    expect(await grantDueSubscriptionTokens(await sub(f.subId))).toBe(false);
  });
  it('allows a later rolling allowance but requires a fresh receipt for the next paid term', async () => {
    const f = await fixture('quarterly');
    await grantPaidSubscriptionTokens(f.input);
    await db
      .update(saasTokenTransactions)
      .set({ createdAt: new Date(Date.now() - 31 * DAY) })
      .where(eq(saasTokenTransactions.organizationId, f.orgId));
    expect(await grantDueSubscriptionTokens(await sub(f.subId))).toBe(true);
    expect(await getTokenBalance(f.orgId)).toBe(2000);
    const next = {
      ...f.input,
      periodStart: new Date(),
      periodEnd: new Date(Date.now() + 90 * DAY),
      receipt: {
        ...f.input.receipt,
        reference: 'invoice_next',
        paidAt: new Date(),
      },
    };
    await db
      .update(saasSubscriptions)
      .set({
        currentPeriodStart: next.periodStart,
        currentPeriodEnd: next.periodEnd,
      })
      .where(eq(saasSubscriptions.id, f.subId));
    expect(await grantDueSubscriptionTokens(await sub(f.subId))).toBe(false);
    expect(await grantPaidSubscriptionTokens(next)).toBe(true);
    expect(await getTokenBalance(f.orgId)).toBe(3000);
  });
  it('records a zero allowance once without fabricating a token ledger entry', async () => {
    const f = await fixture();
    allowance = 0;
    expect(await grantPaidSubscriptionTokens(f.input)).toBe(true);
    expect(await grantPaidSubscriptionTokens(f.input)).toBe(false);
    expect((await receipts(f.orgId))[0]).toMatchObject({
      tokenAmount: 0,
      ledgerId: null,
    });
    expect(await getTokenBalance(f.orgId)).toBe(0);
  });
  it('requires explicit payment proof and does not affect default calendar webhook handling', async () => {
    const f = await fixture();
    await expect(
      handleSubscriptionWebhookEvent({
        providerId: 'synthetic',
        event: { type: 'subscription.paid' },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    clearBillingConfig();
    await handleSubscriptionWebhookEvent({
      providerId: 'synthetic',
      event: { type: 'subscription.paid' },
    });
    expect(await getTokenBalance(f.orgId)).toBe(0);
  });
});

it('checks paid callback customer, local subscription and price before credit and identity on replay', async () => {
  const { orgId, subId, input } = await fixture();
  await db
    .update(saasSubscriptions)
    .set({ providerPriceId: 'price_correct' })
    .where(eq(saasSubscriptions.id, subId));
  const event = {
    type: 'subscription.paid' as const,
    organizationId: orgId,
    subscriptionId: subId,
    providerCustomerId: 'synthetic',
    providerPriceId: 'price_correct',
    providerSubscriptionId: input.providerSubscriptionId,
    planId: input.planId,
    interval: input.interval,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    paymentReceipt: input.receipt,
  };
  const pay = (change: Partial<typeof event>) =>
    handleSubscriptionWebhookEvent({
      providerId: input.providerId,
      event: { ...event, ...change },
    });
  const wrong = [
    { providerCustomerId: 'other' },
    { subscriptionId: crypto.randomUUID() },
  ];
  for (const target of wrong)
    await expect(pay(target)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(pay({ providerPriceId: 'other' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(await receipts(orgId)).toHaveLength(0);
  expect(await getTokenBalance(orgId)).toBe(0);
  await pay({});
  for (const target of wrong)
    await expect(pay(target)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await receipts(orgId)).toHaveLength(1);
  expect(await getTokenBalance(orgId)).toBe(1000);
});
it('does not record a zero-token receipt for a blocked owner', async () => {
  const { orgId, input } = await fixture(),
    id = crypto.randomUUID();
  allowance = 0;
  await db
    .insert(user)
    .values({ id, name: 'Synthetic', email: id + '@example.invalid' });
  try {
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId: id,
      role: 'owner',
      createdAt: new Date(),
    });
    await blockUserWrites(db, id);
    await expect(grantPaidSubscriptionTokens(input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(await receipts(orgId)).toHaveLength(0);
  } finally {
    await db.delete(member).where(eq(member.organizationId, orgId));
    await db.delete(userWriteFences).where(eq(userWriteFences.userId, id));
    await db.delete(user).where(eq(user.id, id));
  }
});
