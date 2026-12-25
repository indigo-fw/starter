import { TRPCError } from '@trpc/server';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  type SubscriptionsDeps,
  setSubscriptionsDeps,
} from '@/core-subscriptions/deps';
import {
  clearBillingConfig,
  setBillingConfig,
} from '@/core-subscriptions/lib/billing-config';
import { grantDueSubscriptionTokens } from '@/core-subscriptions/lib/token-grants';
import {
  addTokens,
  getTokenBalance,
} from '@/core-subscriptions/lib/token-service';
import {
  saasSubscriptions,
  saasTokenBalances,
  saasTokenTransactions,
} from '@/core-subscriptions/schema/subscriptions';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';
import { clearHooks, registerHook } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import { organization } from '@/server/db/schema/organization';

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
const deps: SubscriptionsDeps = {
  getPlans: () => [plan],
  getPlan: () => plan,
  getPlanByProviderPriceId: () => undefined,
  getProviderPriceId: () => null,
  resolveOrgId: async (id, userId) => id ?? userId,
  sendOrgNotification: () => {},
  enqueueTemplateEmail: async () => {},
  broadcastEvent: () => {},
};

async function makeSub(
  orgId?: string,
  patch: Partial<typeof saasSubscriptions.$inferInsert> = {}
) {
  const organizationId = orgId ?? crypto.randomUUID();
  if (!orgId) {
    await db.insert(organization).values({
      id: organizationId,
      name: 'Rolling grants test',
      slug: organizationId,
      createdAt: new Date(),
    });
    orgs.push(organizationId);
  }
  const id = crypto.randomUUID();
  await db.insert(saasSubscriptions).values({
    id,
    organizationId,
    providerId: 'synthetic',
    providerCustomerId: 'synthetic',
    planId: plan.id,
    interval: 'quarterly',
    status: 'active',
    currentPeriodStart: new Date(Date.now() - 60 * DAY),
    currentPeriodEnd: new Date(Date.now() + 30 * DAY),
    ...patch,
  });
  return readSub(id);
}
async function readSub(id: string) {
  const [sub] = await db
    .select()
    .from(saasSubscriptions)
    .where(eq(saasSubscriptions.id, id))
    .limit(1);
  if (!sub) throw new Error('Missing synthetic subscription');
  return sub;
}
async function oldCredit(
  orgId: string,
  daysAgo: number,
  reason = 'subscription_grant'
) {
  await db.insert(saasTokenTransactions).values({
    organizationId: orgId,
    amount: 1000,
    balanceAfter: 0,
    reason,
    createdAt: new Date(Date.now() - daysAgo * DAY),
  });
}
beforeEach(() => {
  clearHooks();
  setSubscriptionsDeps(deps);
  setBillingConfig({
    mode: 'subscription-tokens',
    rollingTokenGrant: {
      requirePaymentReceipt: false,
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

describe('rolling grants with PostgreSQL', () => {
  it('credits permanent tokens once despite concurrent workers and overlapping subscriptions', async () => {
    const a = await makeSub();
    const b = await makeSub(a.organizationId);
    const results = await Promise.all([
      grantDueSubscriptionTokens(a),
      grantDueSubscriptionTokens(b),
      grantDueSubscriptionTokens(a),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await getTokenBalance(a.organizationId)).toBe(1000);
    const [wallet] = await db
      .select()
      .from(saasTokenBalances)
      .where(eq(saasTokenBalances.organizationId, a.organizationId))
      .limit(1);
    expect(wallet).toMatchObject({ balance: 1000, planBalance: 0 });
  });
  it('does not treat a plan change or a different subscription as a fresh grant', async () => {
    const first = await makeSub();
    await oldCredit(first.organizationId, 29);
    const next = await makeSub(first.organizationId, {
      currentPeriodStart: new Date(Date.now() - DAY),
    });
    expect(await grantDueSubscriptionTokens(next)).toBe(false);
    expect(await getTokenBalance(first.organizationId)).toBe(0);
  });
  it('grants one allowance after a long gap without backfilling missed months', async () => {
    const sub = await makeSub();
    await oldCredit(sub.organizationId, 90);
    expect(await grantDueSubscriptionTokens(sub)).toBe(true);
    expect(await getTokenBalance(sub.organizationId)).toBe(1000);
    expect(await grantDueSubscriptionTokens(await readSub(sub.id))).toBe(false);
  });
  it('uses imported history together with native credits', async () => {
    const sub = await makeSub();
    await oldCredit(sub.organizationId, 60);
    setSubscriptionsDeps({
      ...deps,
      getHistoricalSubscriptionGrantAt: async () =>
        new Date(Date.now() - 20 * DAY),
    });
    expect(await grantDueSubscriptionTokens(sub)).toBe(false);
    expect((await readSub(sub.id)).lastGrantPeriodKey).toBeNull();
    setSubscriptionsDeps({
      ...deps,
      getHistoricalSubscriptionGrantAt: async () =>
        new Date(Date.now() - 40 * DAY),
    });
    expect(await grantDueSubscriptionTokens(sub)).toBe(true);
  });
  it('ignores purchases for subscription cadence and rejects future credit timestamps', async () => {
    const sub = await makeSub();
    await oldCredit(sub.organizationId, 1, 'purchase');
    await oldCredit(sub.organizationId, -1);
    expect(await grantDueSubscriptionTokens(sub)).toBe(false);
  });
  it.each(['monthly', null])(
    'does not automatically grant for interval %s',
    async (interval) => {
      const sub = await makeSub(undefined, { interval });
      expect(await grantDueSubscriptionTokens(sub)).toBe(false);
    }
  );
  it.each(['trialing', 'past_due', 'canceled', 'unpaid'])(
    'does not grant for %s',
    async (status) => {
      expect(
        await grantDueSubscriptionTokens(await makeSub(undefined, { status }))
      ).toBe(false);
    }
  );
  it('rejects stale cancellation and newer claims without a credit', async () => {
    const sub = await makeSub();
    await db
      .update(saasSubscriptions)
      .set({ status: 'canceled' })
      .where(eq(saasSubscriptions.id, sub.id));
    expect(await grantDueSubscriptionTokens(sub)).toBe(false);
    await db
      .update(saasSubscriptions)
      .set({ status: 'active', lastGrantPeriodKey: 'R:1' })
      .where(eq(saasSubscriptions.id, sub.id));
    expect(await grantDueSubscriptionTokens(sub)).toBe(false);
    expect(await getTokenBalance(sub.organizationId)).toBe(0);
  });
  it('rolls back claims on financial-policy denial and allows an evidence-backed retry', async () => {
    const sub = await makeSub();
    registerHook('subscriptions.tokens.authorize', () => {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Synthetic financial hold',
      });
    });
    await expect(grantDueSubscriptionTokens(sub)).rejects.toThrow(
      'Synthetic financial hold'
    );
    expect((await readSub(sub.id)).lastGrantPeriodKey).toBeNull();
    expect(await getTokenBalance(sub.organizationId)).toBe(0);
    clearHooks();
    expect(await grantDueSubscriptionTokens(sub)).toBe(true);
  });
  it('propagates missing import evidence and rolls back without inventing a first grant', async () => {
    const sub = await makeSub();
    setSubscriptionsDeps({
      ...deps,
      getHistoricalSubscriptionGrantAt: async () => {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Missing historical evidence',
        });
      },
    });
    await expect(grantDueSubscriptionTokens(sub)).rejects.toThrow(
      'Missing historical evidence'
    );
    expect((await readSub(sub.id)).lastGrantPeriodKey).toBeNull();
  });
  it('does not silently switch back to calendar grants', async () => {
    const sub = await makeSub();
    await grantDueSubscriptionTokens(sub);
    setBillingConfig({ mode: 'subscription-tokens' });
    await expect(
      grantDueSubscriptionTokens(await readSub(sub.id))
    ).rejects.toThrow('explicit schedule migration');
    expect(await getTokenBalance(sub.organizationId)).toBe(1000);
  });
  it('rejects conflicting expiry/upfront configuration before mutation', async () => {
    const sub = await makeSub();
    setBillingConfig({
      mode: 'subscription-tokens',
      rollingTokenGrant: {
        requirePaymentReceipt: false,
        days: 30,
        intervals: ['quarterly'],
        bucket: 'purchased',
      },
      yearlyTokenGrant: 'upfront',
    });
    await expect(grantDueSubscriptionTokens(sub)).rejects.toThrow(
      'cannot combine'
    );
    expect((await readSub(sub.id)).lastGrantPeriodKey).toBeNull();
  });
});

it('serializes grants without blocking ordinary credit foreign-key locks', async () => {
  const sub = await makeSub();
  await Promise.all([
    grantDueSubscriptionTokens(sub),
    addTokens(sub.organizationId, 5, 'purchase'),
    grantDueSubscriptionTokens(sub),
  ]);
  expect(await getTokenBalance(sub.organizationId)).toBe(1005);
});
it('does not issue periodic credits with an unknown paid end', async () => {
  const sub = await makeSub(undefined, { currentPeriodEnd: null });
  expect(await grantDueSubscriptionTokens(sub)).toBe(false);
});

it('ignores a recent purchase when the subscription allowance is otherwise due', async () => {
  const sub = await makeSub();
  await oldCredit(sub.organizationId, 1, 'purchase');
  expect(await grantDueSubscriptionTokens(sub)).toBe(true);
});
