import { acquisitionReceipts } from '../lib/acquisition-receipts';
import { clearBillingConfig, setBillingConfig } from '../lib/billing-config';
import * as clock from '../lib/membership-clock';
import {
  decideMembership,
  decisionSchema,
  eraseMembershipDecisions,
  exportMembershipDecisions,
  installLocalMembershipDecisions,
  membershipTerms,
  recordLocalRenewalFailure,
  settleLocalRenewal,
} from '../lib/membership-decisions';
import { membershipHistory } from '../lib/membership-history';
import { getEntitlementSubscription } from '../lib/subscription-access';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { expect, it, vi } from 'vitest';

import { recordVerifiedCheckoutPayment } from '@/core-subscriptions/lib/checkout-payment-link';
import {
  saasTokenBalances as balances,
  saasSubscriptionCheckouts as checks,
  saasSubscriptionPaymentGrants as grants,
  saasTokenTransactions as ledger,
  saasSubscriptions as subs,
} from '@/core-subscriptions/schema/subscriptions';
import { SubscriptionStatus as Status } from '@/core-subscriptions/types/billing';
import {
  BillingCheckoutKind as Kind,
  CheckoutPaymentStatus as Payment,
  SubscriptionCheckoutStatus as State,
} from '@/core-subscriptions/types/checkout';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { registerHook } from '@/core/lib/module/module-hooks';
import * as schema from '@/server/db/schema';
import { session, user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';

vi.mock('../deps', () => ({
  getSubscriptionsDeps: () => ({
    resolveOrgId: async (id: string) => id,
    broadcastEvent: () => undefined,
  }),
}));

it('binds renewal decisions to a paid term, owner and exact quote with one bonus, one discount and no charge', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable local database required');
  const client = createPostgresClient(url.toString(), {
    max: 4,
    onnotice: () => {},
  });
  const db = drizzle(client, { schema });
  vi.stubEnv('MOCK_AI', 'true');
  const ids: string[] = [];
  async function instant() {
    const [row] = await db.execute<{ millis: number }>(
      sql`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::double precision AS millis LIMIT 1`
    );
    if (!row) throw Error('Missing DB clock');
    return row.millis;
  }
  async function create() {
    const id = crypto.randomUUID();
    await db.insert(user).values({
      id,
      name: 'Synthetic',
      email: id + '@example.test',
      ...nativeUserLifecycleFields(false, await instant()),
    });
    ids.push(id);
    await db.insert(organization).values({ id, slug: id, name: 'Test only' });
    await db.insert(member).values({
      id: crypto.randomUUID(),
      role: 'owner',
      // Use the fixture clock for membership as well as checkout. A default timestamp can have extra microseconds.
      createdAt: new Date(await instant()),
      userId: id,
      organizationId: id,
    });
    return id;
  }
  const wallet = async (id: string) =>
    (
      await db
        .select()
        .from(balances)
        .where(eq(balances.organizationId, id))
        .limit(1)
    )[0];
  const providerId = 'local-test',
    currency = 'usd',
    planId = 'membership-usd',
    interval = 'monthly';

  let active = true;
  let usedElsewhere = '';
  let priceMonthly = 1000;
  setBillingConfig({ mode: 'subscription-tokens' });
  const dispose = installLocalMembershipDecisions({
    enabled: () => active,
    bonus: 1000,
    discountPercent: 50,
    offerUsed: async (_tx, userId) => userId === usedElsewhere,
    plan: (id) => ({
      id,
      currency,
      name: 'Sample',
      description: 'Test',
      providerPrices: {},
      priceMonthly,
      monthlyTokens: 1000,
      priceQuarterly: 2700,
      priceYearly: 9000,
      features: {
        maxMembers: 1,
        maxStorageMb: 0,
        customDomain: false,
        apiAccess: false,
        prioritySupport: false,
      },
    }),
  });
  async function agreement() {
    const next = await create(),
      scope = { userId: next, organizationId: next };
    const subscriptionId = crypto.randomUUID(),
      checkoutId = crypto.randomUUID(),
      providerReference = crypto.randomUUID();
    const start = new Date(await instant()),
      end = new Date(start.getTime() + 86400000);
    await db.insert(subs).values({
      id: subscriptionId,
      providerId,
      providerCustomerId: crypto.randomUUID(),
      providerSubscriptionId: crypto.randomUUID(),
      organizationId: next,
      planId,
      status: Status.ACTIVE,
      interval,
      currentPeriodStart: start,
      currentPeriodEnd: end,
    });
    const base = {
      organizationId: next,
      providerId,
      subscriptionId,
      interval,
      planId,
      currency,
      tokenAmount: 0,
      tokenBucket: 'purchased',
    };
    const paymentReference = crypto.randomUUID();
    await db.insert(grants).values({
      ...base,
      amountCents: 1000,
      periodStart: start,
      periodEnd: end,
      paymentReference,
      paidAt: start,
    });
    await expect(membershipTerms(db, scope)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await db.insert(checks).values({
      id: checkoutId,
      organizationId: next,
      userId: next,
      providerId,
      providerReference,
      kind: Kind.SUBSCRIPTION,
      subscriptionId,
      planId,
      interval,
      amountCents: 1000,
      currency,
      status: State.FULFILLED,
      paymentStatus: Payment.ACCEPTED,
      createdAt: start,
    });
    await db.transaction((tx) =>
      recordVerifiedCheckoutPayment(tx, next, {
        checkoutId,
        organizationId: next,
        providerId,
        providerCheckoutReference: providerReference,
        subscriptionId,
        receipt: {
          amountCents: 1000,
          currency,
          reference: paymentReference,
          paidAt: start,
        },
      })
    );

    const read = async () => {
      const v = await membershipTerms(db, scope);
      if (!v) throw Error('Missing local terms');
      return v;
    };
    return { scope, read, subscriptionId, checkoutId };
  }
  try {
    const { scope, read, subscriptionId } = await agreement();
    const initial = await read();
    expect(initial).toMatchObject({
      bonus: 1000,
      discountPrice: 500,
      price: 1000,
      canceled: false,
    });
    usedElsewhere = scope.userId;
    const spent = await read();
    expect(spent).toMatchObject({
      bonus: null,
      discountPrice: null,
      renewable: true,
    });
    for (const action of ['bonus', 'discount'] as const)
      await expect(
        decideMembership(db, scope, {
          action,
          id: crypto.randomUUID(),
          quote: spent.quote,
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    usedElsewhere = '';
    const command = {
      action: 'bonus' as const,
      id: crypto.randomUUID(),
      quote: initial.quote,
    };
    await expect(
      decideMembership(db, { ...scope, userId: await create() }, command)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const browserId = crypto.randomUUID();
    const browserScope = { ...scope, browserId };
    await db.insert(session).values({
      id: browserId,
      userId: scope.userId,
      token: crypto.randomUUID(),
      activeOrganizationId: scope.organizationId,
      expiresAt: new Date(Date.now() + 3600000),
    });
    const quote = await membershipTerms(db, browserScope);
    if (!quote) throw Error('Missing browser terms');
    expect(quote.quote).not.toBe(initial.quote);
    await expect(
      decideMembership(db, browserScope, command)
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const browserCommand = { ...command, quote: quote.quote };
    await db.delete(session).where(eq(session.id, browserId));
    await expect(membershipTerms(db, browserScope)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      decideMembership(db, browserScope, browserCommand)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await exportMembershipDecisions(db, scope.userId)).toHaveLength(0);
    const fail = registerHook(
      'subscriptions.tokens.authorize',
      async () => {
        throw Error('Synthetic hold');
      },
      { id: 'membership-decision.test' }
    );
    try {
      await expect(decideMembership(db, scope, command)).rejects.toThrow(
        'Synthetic hold'
      );
    } finally {
      fail();
    }
    expect(await exportMembershipDecisions(db, scope.userId)).toHaveLength(0);
    const results = await Promise.all([
      decideMembership(db, scope, command),
      decideMembership(db, scope, command),
    ]);
    expect(results.map((x) => x.replayed).sort()).toEqual([false, true]);
    expect((await wallet(scope.userId))?.balance).toBe(1000);
    expect(
      await db
        .select()
        .from(ledger)
        .where(eq(ledger.organizationId, scope.organizationId))
        .limit(2)
    ).toMatchObject([{ reason: 'cancellation_bonus', amount: 1000 }]);
    await expect(
      decideMembership(db, scope, { ...command, action: 'cancel' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      decideMembership(db, scope, { ...command, id: crypto.randomUUID() })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const after = await read();
    expect(after).toMatchObject({ bonus: null, discountPrice: null });
    const race = await Promise.allSettled(
      ['cancel', 'cancel'].map(() =>
        decideMembership(db, scope, {
          id: crypto.randomUUID(),
          action: 'cancel',
          quote: after.quote,
        })
      )
    );
    expect(race.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const canceled = await read();
    expect(canceled).toMatchObject({
      canceled: true,
      bonus: null,
      discountPrice: null,
    });
    await expect(
      decideMembership(db, scope, {
        action: 'discount',
        quote: canceled.quote,
        id: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const stop = registerHook(
      'subscriptions.checkout.authorize',
      async (_org, _op, context) => {
        expect(context?.tx).toBeDefined();
        throw Error('No new agreement');
      },
      { id: 'membership-decision.test' }
    );
    try {
      await expect(
        decideMembership(db, scope, {
          action: 'resume',
          quote: canceled.quote,
          id: crypto.randomUUID(),
        })
      ).rejects.toThrow('No new agreement');
    } finally {
      stop();
    }
    await decideMembership(db, scope, {
      action: 'resume',
      quote: canceled.quote,
      id: crypto.randomUUID(),
    });
    expect((await read()).canceled).toBe(false);
    await db
      .update(subs)
      .set({ status: Status.PAST_DUE })
      .where(eq(subs.id, subscriptionId));
    const late = await read();
    expect(late).toMatchObject({
      renewable: false,
      bonus: null,
      discountPrice: null,
    });
    await decideMembership(db, scope, {
      action: 'cancel',
      quote: late.quote,
      id: crypto.randomUUID(),
    });
    await expect(
      decideMembership(db, scope, {
        action: 'resume',
        quote: (await read()).quote,
        id: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const returning = await agreement();
    const beforeCancel = await returning.read();
    await decideMembership(db, returning.scope, {
      action: 'cancel',
      quote: beforeCancel.quote,
      id: crypto.randomUUID(),
    });
    const offer = await returning.read();
    expect(offer).toMatchObject({
      canceled: true,
      renewable: true,
      discountPrice: 500,
      bonus: null,
    });
    await expect(
      decideMembership(db, returning.scope, {
        action: 'bonus',
        quote: offer.quote,
        id: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    priceMonthly = 1600;
    expect(await returning.read()).toMatchObject({
      canceled: true,
      renewable: false,
      discountPrice: null,
    });
    const acceptReturn = {
      action: 'discount' as const,
      quote: offer.quote,
      id: crypto.randomUUID(),
    };
    await expect(
      decideMembership(db, returning.scope, acceptReturn)
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    priceMonthly = 1000;
    const competing = await Promise.all([
      decideMembership(db, returning.scope, acceptReturn),
      decideMembership(db, returning.scope, acceptReturn),
    ]);
    expect(competing.filter((v) => v.replayed)).toHaveLength(1);
    expect(await returning.read()).toMatchObject({
      canceled: false,
      price: 500,
      discounted: true,
      discountPrice: null,
      bonus: null,
      end: beforeCancel.end,
    });
    expect(await wallet(returning.scope.userId)).toBeUndefined();
    const another = await agreement();
    const accept = {
      id: crypto.randomUUID(),
      action: 'discount' as const,
      quote: (await another.read()).quote,
    };
    await decideMembership(db, another.scope, accept);
    const discounted = await another.read();
    expect(discounted).toMatchObject({
      price: 500,
      discounted: true,
      bonus: null,
      discountPrice: null,
    });
    await decideMembership(db, another.scope, {
      action: 'cancel',
      id: crypto.randomUUID(),
      quote: discounted.quote,
    });
    const decisionId = crypto.randomUUID();
    await decideMembership(db, another.scope, {
      action: 'change',
      interval: 'quarterly',
      id: decisionId,
      quote: (await another.read()).quote,
    });
    expect(await another.read()).toMatchObject({
      nextInterval: 'quarterly',
      interval: 'monthly',
      price: 1350,
      canceled: false,
    });
    expect(await wallet(another.scope.userId)).toBeUndefined();
    const charge = {
      subscriptionId: another.subscriptionId,
      reference: crypto.randomUUID(),
      decisionId,
      amountCents: 1350,
      currency,
      paidAt: new Date(discounted.end),
    };
    await expect(
      settleLocalRenewal(db, another.scope, charge)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const canceledAgreement = await agreement();
    const canceledView = await canceledAgreement.read();
    const cancelId = crypto.randomUUID();
    const cancellation = {
      action: 'cancel',
      quote: canceledView.quote,
      id: cancelId,
      feedback: { reason: 'not_personal', note: '  Synthetic note  ' },
    } as const;
    for (const feedback of [
      {},
      { note: ' ' },
      { note: 'a'.repeat(2001) },
      { note: 'x\0y' },
      { reason: 'unknown' },
      { reason: 'other', account: 'foreign' },
    ]) {
      expect(
        decisionSchema.safeParse({ ...cancellation, feedback }).success
      ).toBe(false);
    }
    expect(
      decisionSchema.safeParse({ ...cancellation, action: 'bonus' }).success
    ).toBe(false);
    expect(
      decisionSchema.safeParse({
        ...cancellation,
        feedback: { note: 'a'.repeat(2000) },
      }).success
    ).toBe(true);
    expect(
      await decideMembership(db, canceledAgreement.scope, cancellation)
    ).toEqual({ replayed: false });
    expect(
      await decideMembership(db, canceledAgreement.scope, cancellation)
    ).toEqual({ replayed: true });
    await expect(
      decideMembership(db, canceledAgreement.scope, {
        ...cancellation,
        feedback: { reason: 'other' },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(
      await exportMembershipDecisions(db, canceledAgreement.scope.userId)
    ).toMatchObject([
      {
        id: cancelId,
        cancellation_reason: 'not_personal',
        cancellation_note: 'Synthetic note',
      },
    ]);
    expect(
      JSON.stringify(await exportMembershipDecisions(db, scope.userId))
    ).not.toContain('Synthetic note');
    async function renewableAgreement() {
      const a = await agreement();
      const offer = await a.read(),
        decisionId = crypto.randomUUID();
      await decideMembership(db, a.scope, {
        action: 'discount',
        id: decisionId,
        quote: offer.quote,
      });
      const due = new Date(offer.end);
      const event = {
        subscriptionId: a.subscriptionId,
        decisionId,
        reference: crypto.randomUUID(),
        previousAttemptId: null,
        reason: 'soft' as const,
        preferredHourUTC: 10,
      };
      const payment = {
        subscriptionId: a.subscriptionId,
        decisionId,
        reference: crypto.randomUUID(),
        amountCents: 500,
        currency,
        paidAt: due,
      };
      return {
        ...a,
        event,
        payment,
        due,
        access: (at: Date) =>
          db.transaction((tx) =>
            getEntitlementSubscription(a.scope.organizationId, at, { tx })
          ),
      };
    }
    const graceStop = await renewableAgreement(),
      recover = await renewableAgreement(),
      revoked = await renewableAgreement(),
      unpaidStop = await renewableAgreement(),
      exhausted = await renewableAgreement();
    // Advance only the test clock. Actual receipts and the database guards remain intact.
    const frozen = vi
      .spyOn(clock, 'membershipTime')
      .mockResolvedValue(new Date(Date.parse(canceledView.end) + 1000));
    await expect(
      settleLocalRenewal(db, canceledAgreement.scope, {
        ...charge,
        reference: crypto.randomUUID(),
        decisionId: cancelId,
        subscriptionId: canceledAgreement.subscriptionId,
        amountCents: 1000,
        paidAt: new Date(canceledView.end),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await wallet(canceledAgreement.scope.userId)).toBeUndefined();
    expect(await canceledAgreement.read()).toMatchObject({
      canceled: true,
      renewable: false,
      discountPrice: null,
    });
    await db.transaction((tx) =>
      eraseMembershipDecisions(tx, canceledAgreement.scope.userId)
    );
    const [erased] = await db.execute(
      sql`SELECT user_id,cancellation_reason,cancellation_note,action FROM public.saas_membership_decisions WHERE id=${cancelId} LIMIT 1`
    );
    expect(erased).toMatchObject({
      user_id: null,
      cancellation_reason: null,
      cancellation_note: null,
      action: 'cancel',
    });
    const renewal = {
      decisionId: acceptReturn.id,
      subscriptionId: returning.subscriptionId,
      amountCents: 500,
      currency,
      paidAt: new Date(beforeCancel.end),
      reference: crypto.randomUUID(),
    };
    await expect(
      settleLocalRenewal(db, returning.scope, { ...renewal, amountCents: 1000 })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await settleLocalRenewal(db, returning.scope, renewal);
    const observations = sql`SELECT c.id::text AS checkout,c.user_id AS customer,g.payment_reference AS receipt,c.provider_reference AS reference,c.provider_id AS provider,c.organization_id AS org,NULL::text AS buyer,c.currency,c.amount_cents AS amount,'paid'::text AS state,1 AS observations FROM public.saas_subscription_checkouts c JOIN public.saas_subscription_checkout_payment_links l ON l.checkout_id=c.id JOIN public.saas_subscription_payment_grants g ON g.id=l.payment_grant_id`;
    const report = await db.execute(
      sql`SELECT state,amount_cents FROM (${acquisitionReceipts(observations)}) receipts WHERE user_id=${returning.scope.userId} ORDER BY amount_cents LIMIT 3`
    );
    expect([...report]).toEqual([
      { state: 'paid', amount_cents: 500 },
      { state: 'paid', amount_cents: 1000 },
    ]);
    const conflicting = sql`SELECT checkout,customer,'different-payment' AS receipt,reference,provider,org,buyer,currency,amount,state,observations FROM (${observations}) original`;
    const held = await db.execute(
      sql`SELECT state FROM (${acquisitionReceipts(conflicting)}) receipts WHERE user_id=${returning.scope.userId} LIMIT 3`
    );
    expect([...held]).toEqual([{ state: 'held' }, { state: 'held' }]);
    expect(await returning.read()).toMatchObject({
      discounted: false,
      price: 1000,
      discountPrice: null,
      bonus: null,
    });
    expect(
      (await settleLocalRenewal(db, returning.scope, renewal)).replayed
    ).toBe(true);
    await expect(
      settleLocalRenewal(db, another.scope, { ...charge, amountCents: 2700 })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(
      settleLocalRenewal(db, another.scope, {
        ...charge,
        decisionId: accept.id,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const releaseHold = registerHook(
      'subscriptions.tokens.authorize',
      async () => {
        throw Error('Synthetic grant failure');
      },
      { id: 'membership-decision.test' }
    );
    try {
      await expect(
        settleLocalRenewal(db, another.scope, charge)
      ).rejects.toThrow('Synthetic grant failure');
    } finally {
      releaseHold();
    }
    expect(await another.read()).toMatchObject({
      interval: 'monthly',
      nextInterval: 'quarterly',
      price: 1350,
    });
    expect(await wallet(another.scope.userId)).toBeUndefined();
    const twice = await Promise.all([
      settleLocalRenewal(db, another.scope, charge),
      settleLocalRenewal(db, another.scope, charge),
    ]);
    expect(twice.map((v) => v.replayed).sort()).toEqual([false, true]);
    expect(await another.read()).toMatchObject({
      interval: 'quarterly',
      nextInterval: 'quarterly',
      price: 2700,
      discounted: false,
      bonus: null,
      discountPrice: null,
    });
    expect(await wallet(another.scope.userId)).toMatchObject({
      balance: 0,
      planBalance: 1000,
    });
    await expect(
      settleLocalRenewal(db, another.scope, { ...charge, amountCents: 2700 })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      settleLocalRenewal(db, another.scope, {
        ...charge,
        reference: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await db
      .update(checks)
      .set({ status: State.REFUNDED, paymentStatus: Payment.REFUNDED })
      .where(eq(checks.id, another.checkoutId));
    await expect(another.read()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await db.transaction((tx) =>
      eraseMembershipDecisions(tx, another.scope.userId)
    );
    expect(await exportMembershipDecisions(db, another.scope.userId)).toEqual(
      []
    );
    expect(await exportMembershipDecisions(db, scope.userId)).toHaveLength(4);
    frozen.mockResolvedValue(graceStop.due);
    const noReactivatedAccess = registerHook(
      'subscriptions.checkout.authorize',
      async () => {
        throw Error('Member on hold');
      },
      { id: 'membership-decision.test' }
    );
    try {
      await expect(
        recordLocalRenewalFailure(db, graceStop.scope, graceStop.event)
      ).rejects.toThrow('Member on hold');
      expect((await graceStop.read()).failedRenewal).toBe(false);
    } finally {
      noReactivatedAccess();
    }
    const failed = await Promise.all([
      recordLocalRenewalFailure(db, graceStop.scope, graceStop.event),
      recordLocalRenewalFailure(db, graceStop.scope, graceStop.event),
    ]);
    expect(failed.map((x) => x.replayed).sort()).toEqual([false, true]);
    await expect(
      recordLocalRenewalFailure(db, graceStop.scope, {
        ...graceStop.event,
        reason: 'outage',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      recordLocalRenewalFailure(db, returning.scope, {
        ...graceStop.event,
        reference: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const unpaid = await graceStop.read();
    expect(unpaid).toMatchObject({
      failedRenewal: true,
      accessSuspended: false,
      renewable: false,
      canceled: false,
      bonus: null,
      discountPrice: null,
    });
    expect(unpaid.pendingRetry).toBeTruthy();
    expect((await graceStop.access(graceStop.due))?.status).toBe(
      Status.PAST_DUE
    );
    await expect(
      decideMembership(db, graceStop.scope, {
        action: 'cancel',
        quote: unpaid.quote,
        id: crypto.randomUUID(),
        feedback: { reason: 'other' },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await decideMembership(db, graceStop.scope, {
      action: 'cancel',
      quote: unpaid.quote,
      id: crypto.randomUUID(),
    });
    const six = graceStop.due.getTime() + 21600000;
    expect((await graceStop.access(new Date(six - 1)))?.id).toBe(
      graceStop.subscriptionId
    );
    expect(await graceStop.access(new Date(six))).toBeNull();
    expect(await graceStop.read()).toMatchObject({
      canceled: true,
      pendingRetry: null,
    });
    const dueAgain = new Date(unpaid.pendingRetry ?? '');
    frozen.mockResolvedValue(dueAgain);
    await expect(
      settleLocalRenewal(db, graceStop.scope, {
        ...graceStop.payment,
        previousAttemptId: graceStop.event.reference,
        paidAt: dueAgain,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await wallet(graceStop.scope.userId)).toBeUndefined();
    frozen.mockResolvedValue(revoked.due);
    await recordLocalRenewalFailure(db, revoked.scope, {
      ...revoked.event,
      reason: 'revoked',
    });
    expect(await revoked.read()).toMatchObject({
      canceled: true,
      accessSuspended: true,
      pendingRetry: null,
    });
    expect(await revoked.access(revoked.due)).toBeNull();
    await expect(
      settleLocalRenewal(db, revoked.scope, {
        ...revoked.payment,
        previousAttemptId: revoked.event.reference,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    async function suspend(a: typeof recover) {
      frozen.mockResolvedValue(a.due);
      const outage = { ...a.event, reason: 'outage' as const };
      await recordLocalRenewalFailure(db, a.scope, outage);
      expect((await a.read()).pendingRetry).toBe(
        new Date(a.due.getTime() + 14400000).toISOString()
      );
      await expect(
        settleLocalRenewal(db, a.scope, {
          ...a.payment,
          previousAttemptId: outage.reference,
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await expect(
        settleLocalRenewal(db, a.scope, {
          ...a.payment,
          reference: outage.reference,
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      let previous = outage.reference;
      for (let number = 1; number <= 3; number++) {
        const at = new Date((await a.read()).pendingRetry ?? '');
        frozen.mockResolvedValue(at);
        const failure = {
          ...a.event,
          reference: crypto.randomUUID(),
          previousAttemptId: previous,
        };
        await recordLocalRenewalFailure(db, a.scope, failure);
        previous = failure.reference;
        expect((await a.read()).accessSuspended).toBe(number === 3);
        expect(Boolean(await a.access(at))).toBe(number < 3);
      }
      const result = await a.read();
      expect(result.pendingRetry).toBeTruthy();
      const at = new Date(result.pendingRetry ?? '');
      frozen.mockResolvedValue(at);
      return { at, previous, result };
    }
    const stopLate = await suspend(unpaidStop);
    await decideMembership(db, unpaidStop.scope, {
      action: 'cancel',
      id: crypto.randomUUID(),
      quote: stopLate.result.quote,
    });
    await expect(
      recordLocalRenewalFailure(db, unpaidStop.scope, {
        ...unpaidStop.event,
        previousAttemptId: stopLate.previous,
        reference: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await unpaidStop.access(stopLate.at)).toBeNull();
    const last = await suspend(exhausted);
    await recordLocalRenewalFailure(db, exhausted.scope, {
      ...exhausted.event,
      previousAttemptId: last.previous,
      reference: crypto.randomUUID(),
    });
    expect(await exhausted.read()).toMatchObject({
      pendingRetry: null,
      canceled: true,
      accessSuspended: true,
    });
    const dueRetry = await suspend(recover);
    const complete = {
      ...recover.payment,
      paidAt: dueRetry.at,
      previousAttemptId: dueRetry.previous,
    };
    await expect(
      settleLocalRenewal(db, recover.scope, {
        ...complete,
        previousAttemptId: recover.event.reference,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const recovered = await Promise.all([
      settleLocalRenewal(db, recover.scope, complete),
      settleLocalRenewal(db, recover.scope, complete),
    ]);
    expect(recovered.map((a) => a.replayed).sort()).toEqual([false, true]);
    expect(await wallet(recover.scope.userId)).toMatchObject({
      balance: 0,
      planBalance: 1000,
    });
    expect(await recover.read()).toMatchObject({
      failedRenewal: false,
      pendingRetry: null,
      canceled: false,
      discounted: false,
      price: 1000,
    });
    expect((await recover.access(dueRetry.at))?.currentPeriodStart).toEqual(
      recover.due
    );
    const account = recover.scope.userId;
    const sid = crypto.randomUUID();
    await db.insert(session).values({
      id: sid,
      userId: account,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600000),
    });
    const ctx = {
      db,
      headers: new Headers(),
      session: { user: { id: account }, session: { id: sid } },
      activeOrganizationId: account,
    };
    const result = await membershipHistory(ctx, { account });
    expect(result.items).toMatchObject([
      { action: 'settled', receipt: { currency, amountCents: 500 } },
      { action: 'discount', receipt: null, failedAttempts: 3 },
    ]);
    expect(JSON.stringify(result)).not.toContain(complete.reference);
    expect(JSON.stringify(result)).not.toContain(recover.subscriptionId);
    const cursor = result.items[0]?.id;
    expect(
      (await membershipHistory(ctx, { account, before: cursor })).items
    ).toEqual(result.items.slice(1));
    await expect(
      membershipHistory(ctx, { account, before: cancelId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      membershipHistory(
        { ...ctx, headers: new Headers({ 'x-api-key': 'bad' }) },
        { account }
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    active = false;
    await expect(membershipHistory(ctx, { account })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    active = true;
    if (!cursor) throw Error('Missing renewal');
    await db
      .update(grants)
      .set({ paymentReference: 'local-renewal:' + crypto.randomUUID() })
      .where(eq(grants.id, cursor));
    await expect(membershipHistory(ctx, { account })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await db
      .update(grants)
      .set({ paymentReference: 'local-renewal:' + complete.reference })
      .where(eq(grants.id, cursor));
    const history = await exportMembershipDecisions(db, recover.scope.userId);
    expect(history).toContainEqual(
      expect.objectContaining({
        attempts: [
          expect.objectContaining({ failures: 0, reason: 'outage' }),
          expect.objectContaining({ failures: 1 }),
          expect.objectContaining({ failures: 2 }),
          expect.objectContaining({ failures: 3 }),
        ],
      })
    );
    await db.transaction((tx) =>
      eraseMembershipDecisions(tx, recover.scope.userId)
    );
    expect(await exportMembershipDecisions(db, recover.scope.userId)).toEqual(
      []
    );
    expect((await membershipHistory(ctx, { account })).items).toEqual([]);
    active = false;
    expect(await membershipTerms(db, scope)).toBeNull();
    await expect(decideMembership(db, scope, command)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  } finally {
    vi.restoreAllMocks();
    dispose();
    clearBillingConfig();
    vi.unstubAllEnvs();
    for (const id of ids) {
      await db.delete(organization).where(eq(organization.id, id));
      await db.delete(user).where(eq(user.id, id));
    }
    await client.end({ timeout: 5 });
  }
});
