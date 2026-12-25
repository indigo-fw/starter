import { TRPCError } from '@trpc/server';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { setSubscriptionsDeps } from '@/core-subscriptions/deps';
import { assertCheckoutAllowed } from '@/core-subscriptions/lib/account-policy';
import { registerBillingContinuityPolicy } from '@/core-subscriptions/lib/billing-continuity';
import {
  endFinitePlanAccess,
  hasBillingContinuityHold,
  stageFinitePlanAccess,
} from '@/core-subscriptions/lib/finite-access';
import type { FiniteAccessProposal } from '@/core-subscriptions/lib/finite-access-contract';
import {
  createSubscriptionCheckout,
  createTokenPackCheckout,
} from '@/core-subscriptions/lib/subscription-checkout';
import { cancelSubscription } from '@/core-subscriptions/lib/subscription-service';
import {
  saasSubscriptionCheckouts,
  saasSubscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import { BillingCheckoutKind } from '@/core-subscriptions/types/checkout';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { clearHooks, registerHook } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const users: string[] = [],
  orgs: string[] = [],
  digest = 'a'.repeat(64),
  reviewed = async () => {};
beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local billing continuity database required');
});
beforeEach(() => {
  clearHooks();
  registerBillingContinuityPolicy();
  setSubscriptionsDeps({
    getPlans: () => [],
    getPlan: () => undefined,
    getPlanByProviderPriceId: () => undefined,
    getProviderPriceId: () => null,
    resolveOrgId: async (id) => id ?? '',
    sendOrgNotification: async () => {},
    enqueueTemplateEmail: async () => {},
    broadcastEvent: () => {},
  });
});
afterEach(async () => {
  clearHooks();
  if (orgs.length)
    await db
      .delete(organization)
      .where(inArray(organization.id, orgs.splice(0)));
  if (users.length) {
    const ids = users.splice(0);
    await db.delete(user).where(inArray(user.id, ids));
    await db
      .delete(userWriteFences)
      .where(inArray(userWriteFences.userId, ids));
  }
});
async function fixture(held = true) {
  const userId = crypto.randomUUID(),
    organizationId = crypto.randomUUID(),
    id = crypto.randomUUID();
  users.push(userId);
  orgs.push(organizationId);
  await db.insert(user).values({
    id: userId,
    email: userId + '@example.invalid',
    name: 'Synthetic billing continuity',
    ...nativeUserLifecycleFields(false, Date.now() - 86400000),
  });
  await db.insert(organization).values({
    id: organizationId,
    name: 'Synthetic billing continuity',
    slug: organizationId,
  });
  await db
    .insert(member)
    .values({ id: crypto.randomUUID(), userId, organizationId, role: 'owner' });
  const [time] = await db.execute<{
    started: string;
    ended: string;
    observed: string;
  }>(
    sql`SELECT to_char((clock_timestamp() AT TIME ZONE 'UTC')-interval '1 hour','YYYY-MM-DD HH24:MI:SS.US') started,to_char((clock_timestamp() AT TIME ZONE 'UTC')+interval '1 day','YYYY-MM-DD HH24:MI:SS.US') ended,to_char((clock_timestamp() AT TIME ZONE 'UTC')-interval '5 minutes','YYYY-MM-DD HH24:MI:SS.US') observed LIMIT 1`
  );
  if (!time) throw new Error('Synthetic database clock unavailable');
  const proposal: FiniteAccessProposal = {
    id,
    userId,
    organizationId,
    sourceKey: 'synthetic:' + id,
    planId: 'pro',
    validFrom: time.started,
    validUntil: time.ended,
    reviewAfter: null,
    observedAt: time.observed,
    evidenceSha256: digest,
  };
  const scope = { organizationId, userId };
  if (held)
    await db.transaction((tx) => stageFinitePlanAccess(tx, proposal, reviewed));
  return { proposal, scope, buyer: { ...scope, providerId: 'synthetic' } };
}
const checkoutResult = (id: string) => ({
  providerId: 'synthetic',
  url: 'https://payments.example.invalid/checkout/' + id,
});
const pack = {
  id: 'synthetic',
  tokens: 100,
  priceCents: 1000,
  currency: 'usd',
};
it.each(['checkout', 'portal'] as const)(
  'blocks a held %s before a provider callback or checkout row is created',
  async (operation) => {
    const { scope, buyer } = await fixture(),
      create = vi.fn(async (id: string) => checkoutResult(id));
    await expect(
      operation === 'portal'
        ? assertCheckoutAllowed(scope.organizationId, 'portal')
        : createSubscriptionCheckout(
            { ...buyer, planId: 'pro', interval: 'monthly' },
            create
          )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(create).not.toHaveBeenCalled();
    expect(
      await db
        .select()
        .from(saasSubscriptionCheckouts)
        .where(
          eq(saasSubscriptionCheckouts.organizationId, scope.organizationId)
        )
        .limit(2)
    ).toEqual([]);
  }
);
it('allows an explicit one-time pack while retaining the unresolved collection hold', async () => {
  const { buyer, scope } = await fixture(),
    create = vi.fn(async (id: string) => checkoutResult(id));
  await assertCheckoutAllowed(scope.organizationId, 'checkout', {
    kind: BillingCheckoutKind.TOKEN_PACK,
  });
  await createTokenPackCheckout({ ...buyer, pack }, create);
  expect(create).toHaveBeenCalledTimes(1);
  const [checkout] = await db
    .select()
    .from(saasSubscriptionCheckouts)
    .where(eq(saasSubscriptionCheckouts.organizationId, scope.organizationId))
    .limit(1);
  expect(checkout).toMatchObject({
    kind: 'token_pack',
    status: 'pending',
    amountCents: 1000,
    currency: 'usd',
  });
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, scope.organizationId)
    )
  ).toBe(true);
});
it('retains independent financial holds on one-time packs', async () => {
  const { buyer } = await fixture(),
    create = vi.fn(async (id: string) => checkoutResult(id));
  registerHook('subscriptions.checkout.authorize', () => {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Synthetic independent financial hold',
    });
  });
  await expect(
    createTokenPackCheckout({ ...buyer, pack }, create)
  ).rejects.toThrow('Synthetic independent financial hold');
  expect(create).not.toHaveBeenCalled();
});
it.each(['revoked', 'superseded'] as const)(
  'keeps blocking after finite access is %s',
  async (state) => {
    const { scope, proposal, buyer } = await fixture();
    await db.transaction((tx) =>
      endFinitePlanAccess(tx, scope, proposal.id, digest, 'b'.repeat(64), state)
    );
    await expect(
      createSubscriptionCheckout(
        { ...buyer, planId: 'pro', interval: 'monthly' },
        async (id) => checkoutResult(id)
      )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  }
);
it('rechecks hold state inside reservation after an earlier successful preflight', async () => {
  const { scope, buyer, proposal } = await fixture(false),
    create = vi.fn(async (id: string) => checkoutResult(id));
  await assertCheckoutAllowed(scope.organizationId);
  await db.transaction((tx) => stageFinitePlanAccess(tx, proposal, reviewed));
  await expect(
    createSubscriptionCheckout(
      { ...buyer, planId: 'pro', interval: 'monthly' },
      create
    )
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(create).not.toHaveBeenCalled();
});
it('isolates the hold to its original billing account', async () => {
  await fixture();
  const { buyer } = await fixture(false),
    create = vi.fn(async (id: string) => checkoutResult(id));
  await createSubscriptionCheckout(
    { ...buyer, planId: 'pro', interval: 'monthly' },
    create
  );
  expect(create).toHaveBeenCalledTimes(1);
});
it('preserves verified cancellation evidence without clearing the independent hold', async () => {
  const { scope } = await fixture();
  const providerSubscriptionId = 'synthetic:' + crypto.randomUUID();
  await db.insert(saasSubscriptions).values({
    organizationId: scope.organizationId,
    providerId: 'synthetic',
    providerCustomerId: 'synthetic',
    providerSubscriptionId,
    planId: 'pro',
    status: 'active',
    currentPeriodStart: new Date(Date.now() - 1000),
    currentPeriodEnd: new Date(Date.now() + 3600000),
  });
  await cancelSubscription('synthetic', providerSubscriptionId);
  const [sub] = await db
    .select()
    .from(saasSubscriptions)
    .where(eq(saasSubscriptions.organizationId, scope.organizationId))
    .limit(1);
  expect(sub?.status).toBe('canceled');
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, scope.organizationId)
    )
  ).toBe(true);
});
it('refuses staging while a subscription checkout is already in flight', async () => {
  const { scope, buyer, proposal } = await fixture(false);
  let release: (() => void) | undefined, entered: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  const pending = createSubscriptionCheckout(
    { ...buyer, planId: 'pro', interval: 'monthly' },
    async (id) => {
      entered?.();
      await gate;
      return checkoutResult(id);
    }
  );
  try {
    await ready;
    await expect(
      db.transaction((tx) => stageFinitePlanAccess(tx, proposal, reviewed))
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  } finally {
    release?.();
    await pending;
  }
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, scope.organizationId)
    )
  ).toBe(false);
});
it('serializes concurrent staging before checkout admission without calling the provider', async () => {
  const { scope, proposal, buyer } = await fixture(false),
    create = vi.fn(async (id: string) => checkoutResult(id));
  let checkoutPid: number | undefined, pending: Promise<string> | undefined;
  registerHook(
    'subscriptions.checkout.authorize',
    async (_org, _operation, context) => {
      if (context?.tx) {
        const [row] = await context.tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid() pid LIMIT 1`
        );
        checkoutPid = row?.pid;
      }
    }
  );
  await db.transaction((tx) =>
    stageFinitePlanAccess(tx, proposal, async () => {
      pending = createSubscriptionCheckout(
        { ...buyer, planId: 'pro', interval: 'monthly' },
        create
      ).then(
        () => 'accepted',
        (error) =>
          error instanceof TRPCError ? error.code : 'unexpected-error'
      );
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        if (checkoutPid !== undefined) {
          const [row] = await db.execute<{ waiting: boolean }>(
            sql`SELECT cardinality(pg_blocking_pids(${checkoutPid}))>0 waiting LIMIT 1`
          );
          if (row?.waiting) {
            waiting = true;
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
    })
  );
  if (pending === undefined)
    throw new Error('Synthetic checkout was not started');
  expect(await pending).toBe('PRECONDITION_FAILED');
  expect(create).not.toHaveBeenCalled();
  expect(
    await db.transaction((tx) =>
      hasBillingContinuityHold(tx, scope.organizationId)
    )
  ).toBe(true);
});
