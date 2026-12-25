import { setPaymentsDeps } from '../deps';
import { runPurchaseAttributionRetention } from '../jobs/purchase-attribution-retention';
import { recordCheckoutAnalyticsOrigin } from '../lib/checkout-analytics-origin';
import { resolveCheckoutAnalyticsOrigin } from '../lib/purchase-analytics-request';
import { registerPurchaseAttributionPrivacy } from '../lib/purchase-attribution-privacy';
import {
  purchaseAttributions as captures,
  checkoutAnalyticsOrigins as origins,
} from '../lib/purchase-attribution-record';
import { PurchaseAnalyticsBrowserClient } from '../lib/purchase-browser';
import { purchaseAnalyticsRouter } from '../routers/purchase-analytics';
import type { CheckoutAnalyticsOrigin } from '../types/purchase-analytics';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { setSubscriptionsDeps } from '@/core-subscriptions/deps';
import { setBillingConfig } from '@/core-subscriptions/lib/billing-config';
import { authorizeCheckoutAnalyticsCapture } from '@/core-subscriptions/lib/checkout-analytics-access';
import { createSubscriptionCheckout } from '@/core-subscriptions/lib/subscription-checkout';
import { saasSubscriptionCheckouts as checkouts } from '@/core-subscriptions/schema/subscriptions';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { clearHooks } from '@/core/lib/module/module-hooks';
import { runGuard } from '@/core/lib/module/module-hooks';
import { setRegisteredSites } from '@/core/lib/site/registry';
import { Role } from '@/core/policy';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';
import { createTRPCContext } from '@/server/trpc';

const authState = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: async () => authState.session } },
}));
vi.mock('@/core/lib/auth/session-invalidation', () => ({
  isSessionInvalidated: () => false,
}));
vi.mock('@/core/lib/api/trpc-rate-limit', () => ({
  applyRateLimit: async () => {},
}));

describe.skipIf(process.env.INDIGO_PURCHASE_ANALYTICS_FIXTURE !== 'true')(
  'protected purchase analytics with native reservation origin',
  () => {
    const owners: string[] = [],
      orgs: string[] = [];
    const deploymentId = '00000000-0000-4000-8000-000000000001';
    const siteId = '00000000-0000-4000-8000-000000000002';
    const otherSiteId = '00000000-0000-4000-8000-000000000003';
    const policy = {
      version: 'router-fixture-1',
      categories: ['necessary', 'analytics'],
    };
    const plan: PlanDefinition = {
      id: 'pro',
      name: 'Pro',
      description: 'Synthetic',
      providerPrices: {},
      priceMonthly: 1234,
      priceYearly: 12340,
      monthlyTokens: 100,
      features: {
        maxMembers: 1,
        maxStorageMb: 1,
        customDomain: false,
        apiAccess: true,
        prioritySupport: false,
      },
    };
    let providerCalls = 0,
      enabled = true;
    function configure(failOrigin = false) {
      setPaymentsDeps({
        getEnabledProviderConfigs: () => [],
        getPlan: () => undefined,
        getPlanByProviderPriceId: () => undefined,
        getProviderPriceId: () => null,
        resolveOrgId: async (id) => id ?? '',
        broadcastEvent: () => {},
        purchaseAnalytics: {
          resolveRequest: async (request) =>
            enabled
              ? {
                  deploymentId,
                  siteId: request.site?.id === 'beta' ? otherSiteId : siteId,
                  registeredSiteKey: request.site?.id ?? null,
                  requestOrigin:
                    request.site?.id === 'beta'
                      ? 'https://beta.example'
                      : 'https://alpha.example',
                  measurementId: 'G-SYNTHETIC1',
                  policy,
                }
              : null,
          authorizeCheckout: authorizeCheckoutAnalyticsCapture,
        },
      });
      setSubscriptionsDeps({
        getPlans: () => [plan],
        getPlan: () => plan,
        getPlanByProviderPriceId: () => plan,
        getProviderPriceId: () => null,
        resolveOrgId: async (id) => id ?? '',
        sendOrgNotification: () => {},
        enqueueTemplateEmail: async () => {},
        broadcastEvent: () => {},
        getCheckoutAnalyticsOrigin: resolveCheckoutAnalyticsOrigin,
        recordCheckoutAnalyticsOrigin: failOrigin
          ? async () => {
              throw new TRPCError({
                code: 'PRECONDITION_FAILED',
                message: 'Synthetic origin storage failure',
              });
            }
          : recordCheckoutAnalyticsOrigin,
      });
    }
    beforeEach(() => {
      clearHooks();
      authState.session = null;
      providerCalls = 0;
      enabled = true;
      setRegisteredSites([
        { id: 'alpha', name: 'Alpha', origins: ['https://alpha.example'] },
        { id: 'beta', name: 'Beta', origins: ['https://beta.example'] },
      ]);
      setBillingConfig({ mode: 'subscription-tokens' });
      configure();
    });
    afterEach(async () => {
      clearHooks();
      setRegisteredSites(null);
      authState.session = null;
      if (owners.length) {
        await db.delete(user).where(inArray(user.id, owners));
        await db
          .delete(userWriteFences)
          .where(inArray(userWriteFences.userId, owners.splice(0)));
      }
      if (orgs.length)
        await db
          .delete(organization)
          .where(inArray(organization.id, orgs.splice(0)));
    });
    afterAll(async () => {
      await db.$client.end({ timeout: 5 });
    });
    async function fixture() {
      const userId = crypto.randomUUID(),
        orgId = crypto.randomUUID();
      owners.push(userId);
      orgs.push(orgId);
      const [actor] = await db
        .insert(user)
        .values({
          id: userId,
          name: 'Synthetic purchase caller',
          email: userId + '@example.invalid',
          emailVerified: true,
        })
        .returning();
      if (!actor) throw new Error('Missing native actor');
      await db
        .insert(organization)
        .values({ id: orgId, name: 'Synthetic purchase account', slug: orgId });
      await db
        .insert(member)
        .values({ id: crypto.randomUUID(), organizationId: orgId, userId });
      const session = {
        user: { ...actor, role: Role.USER },
        session: {
          id: crypto.randomUUID(),
          userId,
          activeOrganizationId: orgId,
        },
      };
      const headers = new Headers({
        host: 'alpha.example',
        origin: 'https://alpha.example',
      });
      authState.session = session;
      const caller = purchaseAnalyticsRouter.createCaller(
        await createTRPCContext({ headers })
      );
      const origin: CheckoutAnalyticsOrigin = {
        deploymentId,
        siteId,
        registeredSiteKey: 'alpha',
        requestOrigin: 'https://alpha.example',
        measurementId: 'G-SYNTHETIC1',
      };
      async function reserve(
        analyticsOrigin: CheckoutAnalyticsOrigin | null = origin
      ) {
        let checkoutId = '';
        const reserved = await createSubscriptionCheckout(
          {
            organizationId: orgId,
            userId,
            providerId: 'synthetic',
            planId: plan.id,
            interval: 'monthly',
            analyticsOrigin: analyticsOrigin ?? undefined,
          },
          async (id) => {
            checkoutId = id;
            providerCalls++;
            return {
              url: 'https://processor.example/checkout',
              transactionId: 'synthetic-' + id,
              providerId: 'synthetic',
            };
          }
        );
        expect(reserved.checkoutId).toBe(checkoutId);
        return checkoutId;
      }
      return { userId, orgId, session, headers, caller, reserve, origin };
    }
    async function grant(
      caller: Awaited<ReturnType<typeof fixture>>['caller']
    ) {
      const consent = await caller.consent();
      return caller.recordConsent({
        expectedActorId: consent.enabled
          ? consent.actorId
          : crypto.randomUUID(),
        expectedPolicy: consent.enabled
          ? {
              version: consent.policy.version,
              categories: [...consent.policy.categories],
            }
          : policy,
        commandId: crypto.randomUUID(),
        expectedRevision: null,
        status: 'granted',
      });
    }
    function input(checkoutId: string, revision: string) {
      return {
        checkoutId,
        kind: 'subscription' as const,
        consentRevision: revision,
        clientId: '123.1794355200',
        sessionId: String(Math.floor(Date.now() / 1000)),
      };
    }

    it('stores origin before provider checkout and captures only a current consented owned reservation', async () => {
      const f = await fixture(),
        decision = await grant(f.caller),
        id = await f.reserve();
      expect(providerCalls).toBe(1);
      const [origin] = await db
        .select()
        .from(origins)
        .where(eq(origins.checkoutId, id))
        .limit(1);
      expect(origin).toMatchObject({
        ...f.origin,
        userId: f.userId,
        organizationId: f.orgId,
      });
      const request = input(id, decision.revision);
      const captured = await f.caller.captureCheckout(request);
      expect(captured).toEqual({ status: 'captured' });
      expect(await f.caller.captureCheckout(request)).toEqual({
        status: 'existing',
      });
      expect(await f.caller.consent()).toMatchObject({
        enabled: true,
        revision: decision.revision,
        status: 'granted',
      });
      const [row] = await db
        .select()
        .from(captures)
        .where(eq(captures.checkoutId, id))
        .limit(1);
      expect(row?.organizationId).toBe(f.orgId);
    });
    it('rejects guest, banned, foreign-origin and missing-origin mutations', async () => {
      const f = await fixture();
      authState.session = null;
      const guest = purchaseAnalyticsRouter.createCaller(
        await createTRPCContext({ headers: f.headers })
      );
      await expect(grant(guest)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      authState.session = {
        ...f.session,
        user: { ...f.session.user, banned: true },
      };
      const banned = purchaseAnalyticsRouter.createCaller(
        await createTRPCContext({ headers: f.headers })
      );
      await expect(grant(banned)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      authState.session = f.session;
      for (const origin of [null, 'https://foreign.example']) {
        const headers = new Headers(f.headers);
        if (origin) headers.set('origin', origin);
        else headers.delete('origin');
        const caller = purchaseAnalyticsRouter.createCaller(
          await createTRPCContext({ headers })
        );
        await expect(grant(caller)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      }
    });
    it('rejects cross-brand and foreign-actor captures without accepting client scope overrides', async () => {
      const f = await fixture(),
        decision = await grant(f.caller),
        id = await f.reserve();
      const beta = purchaseAnalyticsRouter.createCaller(
        await createTRPCContext({
          headers: new Headers({
            host: 'beta.example',
            origin: 'https://beta.example',
          }),
        })
      );
      await expect(
        beta.captureCheckout(input(id, decision.revision))
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const other = await fixture();
      await expect(
        other.caller.captureCheckout(input(id, decision.revision))
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const forged = {
        ...input(id, decision.revision),
        organizationId: other.orgId,
        measurementId: 'G-FORGED1',
      };
      await expect(f.caller.captureCheckout(forged)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    });
    it('requires current account membership and a pending unconfirmed checkout', async () => {
      const f = await fixture(),
        decision = await grant(f.caller),
        id = await f.reserve();
      await db
        .delete(member)
        .where(
          and(eq(member.organizationId, f.orgId), eq(member.userId, f.userId))
        );
      expect(
        await f.caller.captureCheckout(input(id, decision.revision))
      ).toMatchObject({ status: 'skipped', reason: 'checkout_unavailable' });
      expect(
        await db
          .select()
          .from(captures)
          .where(eq(captures.checkoutId, id))
          .limit(1)
      ).toHaveLength(0);
    });
    it('rolls back reservation before any provider call when origin persistence fails', async () => {
      const f = await fixture();
      configure(true);
      await expect(f.reserve()).rejects.toThrow(
        'Synthetic origin storage failure'
      );
      expect(providerCalls).toBe(0);
      expect(
        await db
          .select()
          .from(checkouts)
          .where(eq(checkouts.organizationId, f.orgId))
          .limit(1)
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(origins)
          .where(eq(origins.organizationId, f.orgId))
          .limit(1)
      ).toHaveLength(0);
    });
    it('withholds fenced consent and erases the original checkout identity before a stale session can recapture', async () => {
      const f = await fixture(),
        decision = await grant(f.caller),
        id = await f.reserve();
      await f.caller.captureCheckout(input(id, decision.revision));
      await blockUserWrites(db, f.userId);
      expect(await f.caller.consent()).toMatchObject({
        revision: null,
        status: 'unknown',
      });
      await expect(
        f.caller.captureCheckout(input(id, decision.revision))
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      registerPurchaseAttributionPrivacy(db);
      await runGuard('user.anonymize', f.userId);
      expect(
        await db
          .select()
          .from(origins)
          .where(eq(origins.userId, f.userId))
          .limit(1)
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(captures)
          .where(eq(captures.userId, f.userId))
          .limit(1)
      ).toHaveLength(0);
    });
    it('purges expired browser captures with tracking disabled and preserves checkout origins and consent', async () => {
      const f = await fixture(),
        decision = await grant(f.caller),
        id = await f.reserve();
      await f.caller.captureCheckout(input(id, decision.revision));
      enabled = false;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(Date.now() + 25 * 60 * 60 * 1000));
        await runPurchaseAttributionRetention();
      } finally {
        vi.useRealTimers();
      }
      expect(
        await db
          .select()
          .from(captures)
          .where(eq(captures.checkoutId, id))
          .limit(1)
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(origins)
          .where(eq(origins.checkoutId, id))
          .limit(1)
      ).toHaveLength(1);
      enabled = true;
      expect(await f.caller.consent()).toMatchObject({
        revision: decision.revision,
        status: 'granted',
      });
    });
    it('refuses a choice made under another account after a session switch', async () => {
      const f = await fixture();
      await expect(
        f.caller.recordConsent({
          expectedActorId: crypto.randomUUID(),
          expectedPolicy: policy,
          commandId: crypto.randomUUID(),
          expectedRevision: null,
          status: 'granted',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await f.caller.consent()).toMatchObject({
        status: 'unknown',
        revision: null,
      });
    });
    it('refuses a grant for an unseen policy and accepts withdrawal under the current server policy', async () => {
      const f = await fixture();
      const command = {
        expectedActorId: f.userId,
        expectedPolicy: {
          version: 'old-policy',
          categories: ['necessary'],
        },
        commandId: crypto.randomUUID(),
        expectedRevision: null,
        status: 'granted' as const,
      };
      await expect(f.caller.recordConsent(command)).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
      expect(
        await f.caller.recordConsent({ ...command, status: 'denied' })
      ).toMatchObject({ status: 'denied' });
      expect(await f.caller.consent()).toMatchObject({
        status: 'denied',
        policy,
      });
    });
    it('runs explicit browser decision, native checkout capture and withdrawal through the actual protected callers', async () => {
      const f = await fixture();
      let analytics = true;
      const browser = new PurchaseAnalyticsBrowserClient({
        getActorId: () => f.userId,
        getLocalConsent: () => ({ analytics, policy }),
        rpc: {
          consent: () => f.caller.consent(),
          recordConsent: (command) => f.caller.recordConsent(command),
          captureCheckout: (capture) => f.caller.captureCheckout(capture),
        },
        readSession: async () => ({
          clientId: '123.456',
          sessionId: String(Math.floor(Date.now() / 1000)),
        }),
      });
      try {
        expect(await browser.recordDecision('granted')).toEqual({
          status: 'recorded',
          consent: 'granted',
        });
        const id = await f.reserve();
        expect(
          await browser.captureCheckout({
            kind: 'subscription',
            checkoutId: id,
          })
        ).toEqual({ status: 'captured' });
        analytics = false;
        expect(await browser.recordDecision('denied')).toEqual({
          status: 'recorded',
          consent: 'denied',
        });
        expect(
          await db
            .select()
            .from(captures)
            .where(eq(captures.checkoutId, id))
            .limit(1)
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(origins)
            .where(eq(origins.checkoutId, id))
            .limit(1)
        ).toHaveLength(1);
      } finally {
        browser.dispose();
      }
    });
    it('leaves the original checkout path unchanged when analytics is disabled', async () => {
      const f = await fixture();
      enabled = false;
      expect(await f.caller.consent()).toEqual({ enabled: false });
      await expect(grant(f.caller)).rejects.toMatchObject({
        code: 'NOT_IMPLEMENTED',
      });
      await f.reserve(null);
      expect(providerCalls).toBe(1);
    });
  }
);
