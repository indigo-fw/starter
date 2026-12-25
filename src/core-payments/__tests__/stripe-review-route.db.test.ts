import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createHmac } from 'node:crypto';
import { expect, it, vi } from 'vitest';

import { POST } from '@/app/api/webhooks/stripe/route';
import {
  clearPaymentWebhookHandlers,
  registerPaymentWebhookHandler,
} from '@/core-payments/lib/webhook-registry';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';

const state = vi.hoisted(() => ({
  db: undefined as DrizzleDB | undefined,
  alert: vi.fn(),
  subscription: vi.fn(),
  grant: vi.fn(),
  notify: vi.fn(),
  current: vi.fn(),
  price: vi.fn(),
}));
vi.mock('@/server/db', () => ({
  get db() {
    if (!state.db) throw Error('Missing DB');
    return state.db;
  },
}));
vi.mock('@/core/lib/email/staff-alert', () => ({
  sendStaffAlert: state.alert,
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));
vi.mock('@/core-subscriptions/deps', () => ({
  getSubscriptionsDeps: () => ({
    getPlanByProviderPriceId: state.price,
    sendOrgNotification: state.notify,
  }),
}));
vi.mock('@/core-subscriptions/lib/token-grants', () => ({
  grantSubscriptionTokensForOrg: state.grant,
}));
vi.mock('@/core/lib/infra/stats-cache', () => ({ invalidateStats: vi.fn() }));
vi.mock('@/core-subscriptions/lib/webhook-handler', () => ({
  handleSubscriptionWebhookEvent: state.subscription,
}));
vi.mock('@/core-payments/lib/factory', () => ({
  getProvider: async () =>
    new (
      await import('@/core-payments/providers/stripe-provider')
    ).StripeProvider(),
}));
vi.mock('@/core-payments/deps', () => ({
  getPaymentsDeps: () => ({
    getPlanByProviderPriceId: state.price,
    readSubscriptionRevision: (provider: string, id: string) =>
      import('@/core-subscriptions/lib/subscription-service').then((m) =>
        m.readSubscriptionRevision(provider, id)
      ),
  }),
}));
vi.mock('@/core-payments/lib/stripe', async () => {
  const { default: Stripe } = await import('stripe');
  const sdk = new Stripe('sk_test_local', {
    httpClient: {
      makeRequest: () => {
        throw Error('No external requests');
      },
      getClientName: () => 'offline',
    },
  });
  vi.spyOn(sdk.subscriptions, 'retrieve').mockImplementation(state.current);
  return {
    getStripe: () => sdk,
    requireStripe: () => sdk,
    getOrCreateStripeCustomer: vi.fn(),
  };
});
it('checks real signatures, fenced refund retries and scoped evidence in the route', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable local database required');
  const client = createPostgresClient(url.href, { max: 4, onnotice: () => {} });
  const db = drizzle(client, { schema });
  state.db = db;
  const secret = 'whsec_' + crypto.randomUUID();
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', secret);
  const ids = Array.from(
    { length: 10 },
    () => 'evt_' + crypto.randomUUID().replaceAll('-', '')
  );
  const org = crypto.randomUUID();
  const charge = 'ch_' + crypto.randomUUID();
  const purchase = vi.fn(async () => ({ credited: true }));
  clearPaymentWebhookHandlers();
  registerPaymentWebhookHandler('token_pack', purchase);
  const full = {
    id: charge,
    object: 'charge',
    livemode: false,
    amount: 900,
    amount_captured: 900,
    amount_refunded: 900,
    refunded: true,
    disputed: false,
    paid: true,
    status: 'succeeded',
    currency: 'usd',
    payment_intent: 'pi_local',
    metadata: { type: 'token_pack' },
    created: 1793491200,
  };
  const partial = {
    ...full,
    amount_refunded: 200,
    refunded: false,
    description: 'sensitive fixture',
  };
  function deliver(
    id: number,
    object: unknown,
    fields: Record<string, unknown> = {},
    bad = false
  ) {
    const payload = JSON.stringify({
      id: ids[id],
      object: 'event',
      livemode: false,
      type: 'charge.refunded',
      created: 1793491201,
      data: { object },
      ...fields,
    });
    const now = Math.floor(Date.now() / 1000);
    const mac = createHmac('sha256', bad ? 'wrong' : secret)
      .update(now + '.' + payload)
      .digest('hex');
    return POST(
      new Request('http://localhost/api/webhooks/stripe', {
        method: 'POST',
        headers: { 'stripe-signature': 't=' + now + ',v1=' + mac },
        body: payload,
      })
    );
  }
  try {
    expect((await deliver(0, partial, {}, true)).status).toBe(400);
    expect(state.alert).toHaveBeenLastCalledWith(
      'stripe-webhook',
      expect.any(Error),
      null,
      { kind: 'unverified' }
    );
    for (const response of [
      await deliver(0, { ...partial, amount_refunded: 901 }),
      await deliver(0, partial, { context: 'acct_external' }),
      await deliver(0, partial, { livemode: true }),
      await deliver(0, partial, { account: 'platform' }),
      await deliver(0, partial, {
        type: 'checkout.session.completed',
        account: 'acct_other',
      }),
    ])
      expect(response.status).toBe(500);
    expect(state.alert).toHaveBeenLastCalledWith(
      'stripe-webhook',
      expect.any(Error),
      null,
      { kind: 'money-event' }
    );
    expect(JSON.stringify(state.alert.mock.calls)).not.toContain(
      'sensitive fixture'
    );
    const results = await Promise.all([
      deliver(0, partial),
      deliver(0, partial),
      deliver(0, partial),
    ]);
    for (const response of results)
      expect(await response.json()).toEqual({ received: true, review: true });
    expect(
      (await deliver(0, { ...partial, amount_refunded: 220 })).status
    ).toBe(500);
    expect((await deliver(0, full)).status).toBe(500);
    for (const response of [
      await deliver(0, full, { account: 'acct_test1' }),
      await deliver(0, full, { account: 'acct_test2' }),
      await deliver(0, { ...full, livemode: true }, { livemode: true }),
      await deliver(1, { ...partial, amount_refunded: 350 }),
      await deliver(
        2,
        {
          object: 'dispute',
          livemode: false,
          id: 'dp_test',
          charge,
          amount: 800,
          currency: 'usd',
          status: 'under_review',
          reason: 'sensitive fixture',
        },
        { type: 'charge.dispute.created' }
      ),
    ])
      expect(await response.json()).toEqual({ received: true, review: true });
    const rows = await db.execute(
      sql`SELECT * FROM public.saas_payment_reviews WHERE charge_id=${charge}`
    );
    expect(rows).toHaveLength(6);
    expect(JSON.stringify(rows)).not.toContain('sensitive fixture');
    expect(purchase).not.toHaveBeenCalled();
    expect(state.subscription).not.toHaveBeenCalled();
    const matches = sql`provider_event_id IN (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`,`
    )})`;
    expect(
      await db.execute(
        sql`SELECT id FROM saas_subscription_events WHERE ${matches}`
      )
    ).toHaveLength(0);
    purchase.mockRejectedValueOnce(new Error('synthetic handler failed'));
    expect((await deliver(3, full)).status).toBe(500);
    expect((await deliver(3, partial)).status).toBe(500);
    expect(
      (await deliver(3, { ...full, payment_intent: 'pi_other' })).status
    ).toBe(500);
    expect(
      (
        await deliver(3, {
          ...full,
          metadata: { type: 'token_pack', orgId: 'changed' },
        })
      ).status
    ).toBe(500);
    expect(await (await deliver(3, full)).json()).toMatchObject({
      credited: true,
    });
    expect(await (await deliver(3, full)).json()).toMatchObject({
      duplicate: true,
    });
    expect(purchase).toHaveBeenCalledTimes(2);
    expect(
      await db.execute(
        sql`SELECT id FROM saas_subscription_events WHERE ${matches}`
      )
    ).toHaveLength(1);
    expect(state.subscription).not.toHaveBeenCalled();

    const update = { type: 'customer.subscription.updated' };
    const subscription = {
      id: 'sub_' + crypto.randomUUID(),
      customer: 'cus_fixture',
      metadata: { orgId: org },
    };
    const processor = {
      ...subscription,
      status: 'active',
      livemode: false,
      cancel_at_period_end: false,
      items: {
        has_more: false,
        data: [
          {
            quantity: 1,
            price: {
              id: 'price_held',
              recurring: { interval: 'month', interval_count: 1 },
            },
            current_period_start: 1793491200,
            current_period_end: 1796083200,
          },
        ],
      },
    };
    state.current.mockResolvedValue(processor);
    state.price.mockReturnValue(undefined);
    expect((await deliver(4, subscription, update)).status).toBe(500);
    expect(state.alert).toHaveBeenLastCalledWith(
      'stripe-webhook',
      expect.any(Error),
      null,
      { kind: 'money-event' }
    );
    expect(state.subscription).not.toHaveBeenCalled();
    const held = ids[4];
    if (!held) throw Error('Missing fixture event');
    const claims = () =>
      db.execute(
        sql`SELECT id FROM saas_subscription_events WHERE provider_event_id=${held}`
      );
    expect(await claims()).toHaveLength(0);

    // Repair the local mapping and deliver the same signed event twice.
    state.price.mockReturnValue({
      id: 'configured',
      providerPrices: { stripe: { monthly: 'price_held' } },
    });
    expect(await (await deliver(4, subscription, update)).json()).toEqual({
      received: true,
    });
    expect(await (await deliver(4, subscription, update)).json()).toMatchObject(
      { duplicate: true }
    );
    expect(await claims()).toHaveLength(1);
    expect(state.subscription).toHaveBeenCalledExactlyOnceWith({
      providerId: 'stripe',
      event: expect.objectContaining({
        type: 'subscription.updated',
        planId: 'configured',
        subscriptionRevision: null,
        interval: 'monthly',
        providerSubscriptionId: subscription.id,
        providerCustomerId: subscription.customer,
      }),
    });
    expect(purchase).toHaveBeenCalledTimes(2);

    // Keep the processor offline. Exercise the real handler and locked update,
    // with an independent local cancellation during the simulated network read.
    await db.execute(
      sql`INSERT INTO organization (id,name,slug) VALUES (${org},'Offline processor fixture',${org})`
    );
    await db.execute(sql`INSERT INTO saas_subscriptions (id, organization_id, provider_id, provider_subscription_id, provider_customer_id,plan_id,status,cancel_at_period_end)
      VALUES (${crypto.randomUUID()},${org},'stripe',${subscription.id},${subscription.customer},'configured','active',false)`);
    const service = await vi.importActual<
      typeof import('@/core-subscriptions/lib/webhook-handler')
    >('@/core-subscriptions/lib/webhook-handler');
    state.subscription
      .mockClear()
      .mockImplementation(service.handleSubscriptionWebhookEvent);
    state.current.mockImplementationOnce(async () => {
      await db.execute(
        sql`UPDATE saas_subscriptions SET cancel_at_period_end=true WHERE organization_id=${org}`
      );
      return processor;
    });
    const check = async () => {
      const [row] = await db.execute(sql`SELECT cancel_at_period_end AS kept,
       (SELECT count(*)::int FROM saas_subscription_events WHERE provider_event_id=${ids[5]}) AS claims
       FROM saas_subscriptions WHERE organization_id=${org}`);
      return row;
    };
    expect((await deliver(5, subscription, update)).status).toBe(500);
    expect(await check()).toMatchObject({ kept: true, claims: 0 });
    expect(state.grant).not.toHaveBeenCalled();
    expect(state.notify).not.toHaveBeenCalled();
    state.current.mockResolvedValue({
      ...processor,
      cancel_at_period_end: true,
    });
    expect(await (await deliver(5, subscription, update)).json()).toEqual({
      received: true,
    });
    expect(await (await deliver(5, subscription, update)).json()).toMatchObject(
      { duplicate: true }
    );
    expect(await check()).toMatchObject({ kept: true, claims: 1 });
    expect(state.grant).toHaveBeenCalledExactlyOnceWith(org, {
      providerId: 'stripe',
      providerSubscriptionId: subscription.id,
    });
    state.grant.mockClear();
    state.notify.mockClear();
    const checkout = { type: 'checkout.session.completed' };
    const session = {
      id: 'cs_test_observed',
      mode: 'subscription',
      subscription: subscription.id,
      customer: subscription.customer,
      metadata: subscription.metadata,
      payment_status: 'paid',
    };
    state.current.mockImplementationOnce(async () => {
      await db.execute(
        sql`UPDATE saas_subscriptions SET status='past_due' WHERE organization_id=${org}`
      );
      return processor;
    });
    const checkActivation = async () => {
      const [row] = await db.execute(
        sql`SELECT status, (SELECT count(*)::int FROM saas_subscription_events WHERE provider_event_id=${ids[6]}) AS claims FROM saas_subscriptions WHERE organization_id=${org}`
      );
      return row;
    };
    expect((await deliver(6, session, checkout)).status).toBe(500);
    expect(await checkActivation()).toMatchObject({
      status: 'past_due',
      claims: 0,
    });
    expect(state.grant).not.toHaveBeenCalled();
    expect(state.notify).not.toHaveBeenCalled();
    expect(await (await deliver(6, session, checkout)).json()).toEqual({
      received: true,
    });
    expect(await (await deliver(6, session, checkout)).json()).toMatchObject({
      duplicate: true,
    });
    expect(await checkActivation()).toMatchObject({
      status: 'active',
      claims: 1,
    });
    expect(state.grant).toHaveBeenCalledTimes(1);
    expect(state.notify).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
    clearPaymentWebhookHandlers();
    state.db = undefined;
    try {
      await db.execute(
        sql`DELETE FROM organization WHERE id=${org} AND name='Offline processor fixture' AND slug=${org}`
      );
      const matches = sql`provider_event_id IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`,`
      )})`;
      await db.execute(
        sql`DELETE FROM public.saas_payment_reviews WHERE ${matches}`
      );
      await db.execute(
        sql`DELETE FROM public.saas_payment_event_routes WHERE ${matches}`
      );
      await db.execute(
        sql`DELETE FROM public.saas_subscription_events WHERE ${matches}`
      );
    } finally {
      await client.end({ timeout: 5 });
    }
  }
}, 30000);
