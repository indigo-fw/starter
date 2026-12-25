import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  getPlanFeatures,
  setPlanResolver,
} from '@/core-subscriptions/lib/feature-gate';
import { assertSubscriptionPeriodPaymentGrant } from '@/core-subscriptions/lib/payment-grant-evidence';
import {
  getBillingSubscription,
  getEntitlementSubscription,
} from '@/core-subscriptions/lib/subscription-access';
import { getSubscription } from '@/core-subscriptions/lib/subscription-service';
import { saasSubscriptionPaymentGrants } from '@/core-subscriptions/schema/subscriptions';
import { saasSubscriptions } from '@/core-subscriptions/schema/subscriptions';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';
import { db } from '@/server/db';
import { organization } from '@/server/db/schema/organization';

beforeAll(() => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Disposable database required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
});

const NOW = new Date('2030-06-15T12:00:00.000Z');
const BEFORE = new Date('2030-06-01T12:00:00.000Z');
const AFTER = new Date('2030-07-01T12:00:00.000Z');
type SubscriptionInput = typeof saasSubscriptions.$inferInsert;
const orgIds: string[] = [];

async function makeOrg() {
  const id = crypto.randomUUID();
  await db.insert(organization).values({
    id,
    name: 'Subscription access test',
    slug: id,
    createdAt: BEFORE,
  });
  orgIds.push(id);
  return id;
}

async function makeSub(orgId: string, values: Partial<SubscriptionInput> = {}) {
  const id = values.id ?? crypto.randomUUID();
  await db.insert(saasSubscriptions).values({
    id,
    organizationId: orgId,
    providerId: 'stripe',
    providerCustomerId: 'synthetic-customer',
    planId: 'pro',
    status: 'active',
    currentPeriodStart: BEFORE,
    currentPeriodEnd: AFTER,
    createdAt: BEFORE,
    updatedAt: BEFORE,
    ...values,
  });
  return id;
}

afterEach(async () => {
  if (orgIds.length)
    await db
      .delete(organization)
      .where(inArray(organization.id, orgIds.splice(0)));
});

const cases: Array<{
  name: string;
  values: Partial<SubscriptionInput>;
  allowed: boolean;
}> = [
  { name: 'paid active term', values: {}, allowed: true },
  {
    name: 'start boundary inclusive',
    values: { currentPeriodStart: NOW },
    allowed: true,
  },
  {
    name: 'future active term',
    values: {
      currentPeriodStart: AFTER,
      currentPeriodEnd: new Date('2030-08-01Z'),
    },
    allowed: false,
  },
  {
    name: 'expired active term',
    values: { currentPeriodEnd: NOW },
    allowed: false,
  },
  {
    name: 'active without a deadline',
    values: { currentPeriodEnd: null },
    allowed: false,
  },
  {
    name: 'active explicit grace',
    values: {
      currentPeriodEnd: new Date('2030-06-10Z'),
      gracePeriodEndsAt: AFTER,
    },
    allowed: true,
  },
  {
    name: 'expired grace',
    values: {
      currentPeriodEnd: new Date('2030-06-10Z'),
      gracePeriodEndsAt: NOW,
    },
    allowed: false,
  },
  {
    name: 'past due still within paid term',
    values: { status: 'past_due' },
    allowed: true,
  },
  {
    name: 'past due explicit grace',
    values: {
      status: 'past_due',
      currentPeriodEnd: new Date('2030-06-10Z'),
      gracePeriodEndsAt: AFTER,
    },
    allowed: true,
  },
  {
    name: 'past due without grace after expiry',
    values: { status: 'past_due', currentPeriodEnd: NOW },
    allowed: false,
  },
  {
    name: 'canceled at paid period end',
    values: { status: 'canceled', cancelAtPeriodEnd: true },
    allowed: true,
  },
  {
    name: 'canceled immediate',
    values: { status: 'canceled' },
    allowed: false,
  },
  {
    name: 'canceled grace cannot extend paid term',
    values: {
      status: 'canceled',
      cancelAtPeriodEnd: true,
      currentPeriodEnd: NOW,
      gracePeriodEndsAt: AFTER,
    },
    allowed: false,
  },
  {
    name: 'trial with trial deadline',
    values: { status: 'trialing', trialEnd: AFTER, currentPeriodEnd: null },
    allowed: true,
  },
  {
    name: 'trial with period deadline',
    values: { status: 'trialing' },
    allowed: true,
  },
  {
    name: 'trial uses earlier trial end',
    values: { status: 'trialing', trialEnd: NOW },
    allowed: false,
  },
  {
    name: 'trial uses earlier period end',
    values: { status: 'trialing', trialEnd: AFTER, currentPeriodEnd: NOW },
    allowed: false,
  },
  {
    name: 'trial without deadlines',
    values: { status: 'trialing', currentPeriodEnd: null },
    allowed: false,
  },
  { name: 'unknown status', values: { status: 'unexpected' }, allowed: false },
  {
    name: 'unpaid with a future end',
    values: { status: 'unpaid', gracePeriodEndsAt: AFTER },
    allowed: false,
  },
  {
    name: 'paused with a future end',
    values: { status: 'paused' },
    allowed: false,
  },
  {
    name: 'incomplete with a future end',
    values: { status: 'incomplete' },
    allowed: false,
  },
  {
    name: 'refund with a future end',
    values: { status: 'refund' },
    allowed: false,
  },
  { name: 'upgraded history', values: { status: 'upgraded' }, allowed: false },
  {
    name: 'missing start uses creation',
    values: { currentPeriodStart: null },
    allowed: true,
  },
  {
    name: 'future creation with missing start',
    values: { currentPeriodStart: null, createdAt: AFTER },
    allowed: false,
  },
  {
    name: 'zero-length term cannot use grace',
    values: { currentPeriodEnd: BEFORE, gracePeriodEndsAt: AFTER },
    allowed: false,
  },
  {
    name: 'negative term cannot use grace',
    values: {
      currentPeriodEnd: new Date('2030-05-01Z'),
      gracePeriodEndsAt: AFTER,
    },
    allowed: false,
  },
];

describe('subscription entitlement against PostgreSQL', () => {
  it.each(cases)('$name: allowed=$allowed', async ({ values, allowed }) => {
    const orgId = await makeOrg();
    const id = await makeSub(orgId, values);
    const result = await getEntitlementSubscription(orgId, NOW);
    expect(result?.id ?? null).toBe(allowed ? id : null);
  });

  it('finds current entitlement through more than a thousand historical/future rows', async () => {
    const orgId = await makeOrg();
    const currentId = await makeSub(orgId);
    const history = Array.from({ length: 1005 }, () => ({
      organizationId: orgId,
      providerId: 'stripe',
      providerCustomerId: 'synthetic',
      planId: 'pro',
      status: 'unpaid',
      currentPeriodStart: NOW,
      currentPeriodEnd: AFTER,
    }));
    await db.insert(saasSubscriptions).values(history);
    await makeSub(orgId, {
      currentPeriodStart: AFTER,
      currentPeriodEnd: new Date('2030-08-01Z'),
    });
    expect((await getEntitlementSubscription(orgId, NOW))?.id).toBe(currentId);
    expect((await getBillingSubscription(orgId, undefined, NOW))?.id).toBe(
      currentId
    );
  });

  it('returns billing history without granting access and scopes provider customer reuse', async () => {
    const orgId = await makeOrg();
    const stripeId = await makeSub(orgId, { status: 'canceled' });
    await makeSub(orgId, {
      providerId: 'other',
      providerCustomerId: 'other-customer',
      status: 'unpaid',
      currentPeriodStart: NOW,
    });
    expect(await getEntitlementSubscription(orgId, NOW)).toBeNull();
    expect((await getBillingSubscription(orgId, 'stripe', NOW))?.id).toBe(
      stripeId
    );
    expect(await getBillingSubscription(orgId, 'missing', NOW)).toBeNull();
    expect((await getSubscription(orgId, 'stripe'))?.id).toBe(stripeId);
  });

  it('does not leak another organization subscription or customer', async () => {
    await makeSub(await makeOrg());
    const emptyOrg = await makeOrg();
    expect(await getEntitlementSubscription(emptyOrg, NOW)).toBeNull();
    expect(await getBillingSubscription(emptyOrg, undefined, NOW)).toBeNull();
  });

  it('orders by period start, then update and creation, with UUID only an exact tie breaker', async () => {
    const orgId = await makeOrg();
    await makeSub(orgId, {
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      currentPeriodStart: new Date('2030-05-01Z'),
      updatedAt: NOW,
    });
    await makeSub(orgId, { updatedAt: new Date('2030-06-02Z') });
    const low = '00000000-0000-4000-8000-000000000001';
    const high = '00000000-0000-4000-8000-000000000002';
    await makeSub(orgId, { id: high, updatedAt: NOW });
    await makeSub(orgId, { id: low, updatedAt: NOW });
    expect((await getEntitlementSubscription(orgId, NOW))?.id).toBe(high);
    expect((await getBillingSubscription(orgId, undefined, NOW))?.id).toBe(
      high
    );
  });

  it('feature gates deny expired/unpaid history and preserve a paid period-end cancellation', async () => {
    const free: PlanDefinition = {
      id: 'free',
      name: 'Free',
      description: 'test',
      providerPrices: {},
      priceMonthly: 0,
      priceYearly: 0,
      features: {
        maxMembers: 1,
        maxStorageMb: 1,
        customDomain: false,
        apiAccess: false,
        prioritySupport: false,
      },
    };
    const pro: PlanDefinition = {
      ...free,
      id: 'pro',
      features: { ...free.features, apiAccess: true },
    };
    setPlanResolver({
      getPlan: (id) => (id === 'pro' ? pro : undefined),
      getFreePlan: () => free,
    });
    const orgId = await makeOrg();
    const start = new Date(Date.now() - 86400000);
    const end = new Date(Date.now() + 86400000);
    await makeSub(orgId, {
      status: 'unpaid',
      currentPeriodStart: start,
      currentPeriodEnd: end,
    });
    await makeSub(orgId, {
      currentPeriodStart: new Date(start.getTime() - 86400000),
      currentPeriodEnd: start,
    });
    expect((await getPlanFeatures(orgId)).apiAccess).toBe(false);
    await makeSub(orgId, {
      status: 'canceled',
      cancelAtPeriodEnd: true,
      currentPeriodStart: start,
      currentPeriodEnd: end,
    });
    expect((await getPlanFeatures(orgId)).apiAccess).toBe(true);
  });
});

it('keeps SQL defaults and paid/future/expired term boundaries on the same UTC clock', async () => {
  const orgId = await makeOrg(),
    id = crypto.randomUUID();
  const [zone] = await db.execute<{ zone: string }>(
    sql`SELECT current_setting('TimeZone') AS zone LIMIT 1`
  );
  expect(zone?.zone).toBe('UTC');
  await db.execute(
    sql`INSERT INTO saas_subscriptions(id,organization_id,provider_id,provider_customer_id,plan_id,status,current_period_start,current_period_end) VALUES (${id},${orgId},'synthetic-utc','synthetic-customer','pro','active',now()-interval '1 minute',now()+interval '1 hour')`
  );
  expect((await getEntitlementSubscription(orgId))?.id).toBe(id);
  await db.execute(
    sql`UPDATE saas_subscriptions SET current_period_start=now()+interval '1 hour',current_period_end=now()+interval '2 hours' WHERE id=${id} AND organization_id=${orgId}`
  );
  expect(await getEntitlementSubscription(orgId)).toBeNull();
  await db.execute(
    sql`UPDATE saas_subscriptions SET current_period_start=now()-interval '2 hours',current_period_end=now()-interval '1 minute' WHERE id=${id} AND organization_id=${orgId}`
  );
  expect(await getEntitlementSubscription(orgId)).toBeNull();
});

it('keeps a caller transaction subscription decision stable until its financial operation finishes', async () => {
  const org = await makeOrg(),
    id = await makeSub(org, { interval: 'monthly' }),
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const reading = db.transaction(async (tx) => {
    expect(
      (await getEntitlementSubscription(org, NOW, { tx, lock: true }))?.id
    ).toBe(id);
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  let updated = false;
  const cancel = db
    .update(saasSubscriptions)
    .set({ status: 'canceled', cancelAtPeriodEnd: false })
    .where(eq(saasSubscriptions.id, id))
    .then(() => {
      updated = true;
    });
  try {
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(updated).toBe(false);
  } finally {
    release.resolve();
    await reading;
    await cancel;
  }
  expect(await getEntitlementSubscription(org, NOW)).toBeNull();
});
it('requires exact current-term payment evidence and refuses missing, foreign-provider, future or incomplete credits', async () => {
  const org = await makeOrg(),
    id = await makeSub(org, { interval: 'monthly' });
  const current = await getEntitlementSubscription(org, NOW);
  expect(current).not.toBeNull();
  if (!current) throw new Error('Synthetic subscription required');
  await expect(
    db.transaction((tx) =>
      assertSubscriptionPeriodPaymentGrant(tx, current, NOW)
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  const receiptId = crypto.randomUUID();
  await db.insert(saasSubscriptionPaymentGrants).values({
    id: receiptId,
    providerId: 'different-provider',
    paymentReference: 'synthetic-' + receiptId,
    organizationId: org,
    subscriptionId: id,
    planId: current.planId,
    interval: 'monthly',
    periodStart: BEFORE,
    periodEnd: AFTER,
    amountCents: 100,
    currency: 'usd',
    paidAt: BEFORE,
    tokenAmount: 0,
    tokenBucket: 'purchased',
    ledgerId: null,
  });
  await expect(
    db.transaction((tx) =>
      assertSubscriptionPeriodPaymentGrant(tx, current, NOW)
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await db
    .update(saasSubscriptionPaymentGrants)
    .set({ providerId: current.providerId, paidAt: AFTER })
    .where(eq(saasSubscriptionPaymentGrants.id, receiptId));
  await expect(
    db.transaction((tx) =>
      assertSubscriptionPeriodPaymentGrant(tx, current, NOW)
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await db
    .update(saasSubscriptionPaymentGrants)
    .set({ paidAt: BEFORE, tokenAmount: 10, ledgerId: crypto.randomUUID() })
    .where(eq(saasSubscriptionPaymentGrants.id, receiptId));
  await expect(
    db.transaction((tx) =>
      assertSubscriptionPeriodPaymentGrant(tx, current, NOW)
    )
  ).rejects.toThrow('Payment grant ledger evidence needs reconciliation');
  await db
    .update(saasSubscriptionPaymentGrants)
    .set({ tokenAmount: 0, ledgerId: null })
    .where(eq(saasSubscriptionPaymentGrants.id, receiptId));
  expect(
    (
      await db.transaction((tx) =>
        assertSubscriptionPeriodPaymentGrant(tx, current, NOW)
      )
    ).id
  ).toBe(receiptId);
  await expect(
    db.transaction((tx) =>
      assertSubscriptionPeriodPaymentGrant(
        tx,
        { ...current, currentPeriodStart: null },
        NOW
      )
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

it('matches native microsecond terms exactly without trusting rounded or stale snapshots', async () => {
  const org = await makeOrg(),
    id = await makeSub(org, { interval: 'monthly' }),
    receiptId = crypto.randomUUID();
  await db.execute(
    sql`UPDATE saas_subscriptions SET current_period_start='2030-06-01 12:00:00.123456'::timestamp,current_period_end='2030-07-01 12:00:00.654321'::timestamp WHERE id=${id} AND organization_id=${org}`
  );
  await db.execute(
    sql`INSERT INTO saas_subscription_payment_grants(id,provider_id,payment_reference,organization_id,subscription_id,plan_id,interval,period_start,period_end,amount_cents,currency,paid_at,token_amount,token_bucket,ledger_id) SELECT ${receiptId},provider_id,${'synthetic-' + receiptId},organization_id,id,plan_id,interval,current_period_start,current_period_end,100,'usd',current_period_start,0,'purchased',NULL FROM saas_subscriptions WHERE id=${id} AND organization_id=${org}`
  );
  const current = await getEntitlementSubscription(org, NOW);
  if (!current) throw new Error('Synthetic subscription required');
  expect(
    (
      await db.transaction((tx) =>
        assertSubscriptionPeriodPaymentGrant(tx, current, NOW)
      )
    ).id
  ).toBe(receiptId);
  await db.execute(
    sql`UPDATE saas_subscription_payment_grants SET period_start=period_start+interval '1 microsecond' WHERE id=${receiptId}`
  );
  await expect(
    db.transaction((tx) =>
      assertSubscriptionPeriodPaymentGrant(tx, current, NOW)
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await db.execute(
    sql`UPDATE saas_subscription_payment_grants SET period_start=period_start-interval '1 microsecond' WHERE id=${receiptId}`
  );
  await db.execute(
    sql`UPDATE saas_subscriptions SET current_period_end=current_period_end+interval '1 second' WHERE id=${id}`
  );
  await expect(
    db.transaction((tx) =>
      assertSubscriptionPeriodPaymentGrant(tx, current, NOW)
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
