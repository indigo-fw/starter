import { PURCHASE_ATTRIBUTION_CANDIDATE } from '../database/purchase-attribution-candidate';
import {
  type PurchaseCaptureInput,
  type PurchaseCheckoutAuthorizer,
  type PurchaseConsentDecision,
  capturePurchaseAttribution,
  purgeExpiredPurchaseAttributions,
  readPurchaseAttribution,
  recordPurchaseAnalyticsConsent,
} from '../lib/purchase-attribution';
import { registerPurchaseAttributionPrivacy } from '../lib/purchase-attribution-privacy';
import {
  purchaseAttributions as captures,
  purchaseAnalyticsConsents as consents,
} from '../lib/purchase-attribution-record';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import { saasSubscriptionCheckouts as checkouts } from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind,
  CheckoutPaymentStatus,
  SubscriptionCheckoutStatus,
} from '@/core-subscriptions/types/checkout';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { prepareModuleDatabaseMigrations } from '@/core/lib/module/database-plan';
import {
  applyModuleDatabaseMigrations,
  assertModuleDatabaseReady,
} from '@/core/lib/module/database-runner';
import { clearHooks, runGuard } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

describe.skipIf(process.env.INDIGO_PURCHASE_ATTRIBUTION_FIXTURE !== 'true')(
  'owned purchase attribution storage',
  () => {
    const owners: string[] = [],
      organizations: string[] = [];
    const policy = {
      version: 'synthetic-1',
      categories: ['necessary', 'analytics', 'marketing'],
    };
    beforeAll(async () => {
      clearHooks();
      const stop = registerPurchaseAttributionPrivacy(db);
      const uninstalled: Record<string, unknown> = {};
      await runGuard('user.export', crypto.randomUUID(), uninstalled);
      expect(uninstalled).toEqual({});
      stop();
      const plan = prepareModuleDatabaseMigrations(process.cwd(), [
        {
          id: 'core-payments',
          requires: [],
          migrations: PURCHASE_ATTRIBUTION_CANDIDATE,
        },
      ]);
      expect(await applyModuleDatabaseMigrations(db.$client, plan)).toEqual({
        applied: 1,
        skipped: 0,
      });
      expect(await applyModuleDatabaseMigrations(db.$client, plan)).toEqual({
        applied: 0,
        skipped: 1,
      });
      await assertModuleDatabaseReady(db.$client, plan);
    });
    beforeEach(() => clearHooks());
    afterEach(async () => {
      clearHooks();
      if (owners.length) {
        await db.delete(captures).where(inArray(captures.userId, owners));
        await db.delete(consents).where(inArray(consents.userId, owners));
        await db
          .delete(userWriteFences)
          .where(inArray(userWriteFences.userId, owners));
        await db.delete(user).where(inArray(user.id, owners.splice(0)));
      }
      if (organizations.length)
        await db
          .delete(organization)
          .where(inArray(organization.id, organizations.splice(0)));
    });
    afterAll(async () => {
      await db.$client.end({ timeout: 5 });
    });

    async function fixture() {
      const userId = crypto.randomUUID(),
        organizationId = crypto.randomUUID();
      owners.push(userId);
      organizations.push(organizationId);
      await db.insert(user).values({
        id: userId,
        name: 'Synthetic analytics owner',
        email: userId + '@example.invalid',
      });
      await db.insert(organization).values({
        id: organizationId,
        name: 'Synthetic analytics account',
        slug: organizationId,
      });
      const scope = {
        userId,
        organizationId,
        deploymentId: crypto.randomUUID(),
        siteId: crypto.randomUUID(),
        measurementId: 'G-SYNTHETIC1',
        checkoutKind: 'subscription' as const,
        checkoutId: crypto.randomUUID(),
      };
      await db.insert(checkouts).values({
        id: scope.checkoutId,
        organizationId,
        userId,
        providerId: 'synthetic',
        kind: BillingCheckoutKind.SUBSCRIPTION,
        planId: 'pro',
        interval: 'monthly',
        status: SubscriptionCheckoutStatus.PENDING,
        paymentStatus: CheckoutPaymentStatus.UNKNOWN,
      });
      const consentScope = {
        userId,
        deploymentId: scope.deploymentId,
        siteId: scope.siteId,
        measurementId: scope.measurementId,
      };
      const at = new Date();
      const choice: PurchaseConsentDecision = {
        scope: consentScope,
        commandId: crypto.randomUUID(),
        expectedRevision: null,
        status: 'granted',
        policy,
      };
      const decision = await recordPurchaseAnalyticsConsent(db, choice, at);
      const input: PurchaseCaptureInput = {
        scope,
        consentRevision: decision.revision,
        policy,
        clientId: '123456.1794355200',
        sessionId: String(Math.floor(at.getTime() / 1000)),
      };
      const authorize: PurchaseCheckoutAuthorizer = async (tx, candidate) => {
        const [row] = await tx
          .select({ id: checkouts.id })
          .from(checkouts)
          .where(
            and(
              eq(checkouts.id, candidate.checkoutId),
              eq(checkouts.organizationId, candidate.organizationId),
              eq(checkouts.userId, candidate.userId),
              eq(checkouts.kind, candidate.checkoutKind),
              eq(checkouts.status, SubscriptionCheckoutStatus.PENDING)
            )
          )
          .limit(1);
        return !!row;
      };
      return { scope, consentScope, at, choice, decision, input, authorize };
    }
    it('retains exact consent replay and captures once without extending expiry', async () => {
      const f = await fixture();
      expect(
        await recordPurchaseAnalyticsConsent(
          db,
          f.choice,
          new Date(f.at.getTime() + 1000)
        )
      ).toEqual({ ...f.decision, replayed: true });
      expect(
        await recordPurchaseAnalyticsConsent(
          db,
          {
            ...f.choice,
            commandId: f.choice.commandId.toUpperCase(),
            scope: {
              ...f.choice.scope,
              deploymentId: f.choice.scope.deploymentId.toUpperCase(),
              siteId: f.choice.scope.siteId.toUpperCase(),
            },
          },
          f.at
        )
      ).toEqual({ ...f.decision, replayed: true });
      const first = await capturePurchaseAttribution(
        db,
        f.input,
        f.authorize,
        f.at
      );
      const second = await capturePurchaseAttribution(
        db,
        f.input,
        f.authorize,
        new Date(f.at.getTime() + 1000)
      );
      expect(first.status).toBe('captured');
      expect(second.status).toBe('existing');
      if (
        !('id' in first) ||
        typeof first.id !== 'string' ||
        !('id' in second) ||
        typeof second.id !== 'string'
      )
        throw new Error('Missing capture');
      expect(second.id).toBe(first.id);
      expect(second.expiresAt).toEqual(first.expiresAt);
      const read = await readPurchaseAttribution(db, f.scope, policy, f.at);
      expect(read?.clientId).toBe(f.input.clientId);
      expect(read?.consentRevision).toBe(f.decision.revision);
      expect(
        await readPurchaseAttribution(
          db,
          { ...f.scope, userId: crypto.randomUUID() },
          policy,
          f.at
        )
      ).toBeNull();
      expect(
        await readPurchaseAttribution(
          db,
          { ...f.scope, siteId: crypto.randomUUID() },
          policy,
          f.at
        )
      ).toBeNull();
      expect(
        await readPurchaseAttribution(
          db,
          { ...f.scope, measurementId: 'G-OTHER111' },
          policy,
          f.at
        )
      ).toBeNull();
    });
    it('withdraws consent atomically and refuses stale-cookie grants and capture revisions', async () => {
      const f = await fixture();
      await capturePurchaseAttribution(db, f.input, f.authorize, f.at);
      const denied = await recordPurchaseAnalyticsConsent(
        db,
        {
          ...f.choice,
          commandId: crypto.randomUUID(),
          expectedRevision: f.decision.revision,
          status: 'denied',
        },
        f.at
      );
      expect(
        await readPurchaseAttribution(db, f.scope, policy, f.at)
      ).toBeNull();
      expect(
        await capturePurchaseAttribution(db, f.input, f.authorize, f.at)
      ).toMatchObject({ status: 'skipped', reason: 'consent_missing' });
      await expect(
        recordPurchaseAnalyticsConsent(db, f.choice, f.at)
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const granted = await recordPurchaseAnalyticsConsent(
        db,
        {
          ...f.choice,
          commandId: crypto.randomUUID(),
          expectedRevision: denied.revision,
        },
        f.at
      );
      expect(granted.revision).not.toBe(f.decision.revision);
      expect(
        await capturePurchaseAttribution(db, f.input, f.authorize, f.at)
      ).toMatchObject({ reason: 'consent_missing' });
      expect(
        await capturePurchaseAttribution(
          db,
          { ...f.input, consentRevision: granted.revision },
          f.authorize,
          f.at
        )
      ).toMatchObject({ status: 'captured' });
    });
    it('rejects command reuse with changed consent payload and foreign checkout capture', async () => {
      const f = await fixture();
      await expect(
        recordPurchaseAnalyticsConsent(
          db,
          { ...f.choice, status: 'denied' },
          f.at
        )
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(
        await capturePurchaseAttribution(
          db,
          {
            ...f.input,
            scope: { ...f.scope, checkoutId: crypto.randomUUID() },
          },
          f.authorize,
          f.at
        )
      ).toMatchObject({ reason: 'checkout_unavailable' });
      const first = await capturePurchaseAttribution(
        db,
        f.input,
        f.authorize,
        f.at
      );
      expect(first.status).toBe('captured');
      await expect(
        capturePurchaseAttribution(
          db,
          { ...f.input, clientId: '789.1794355200' },
          f.authorize,
          f.at
        )
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });
    it('serializes simultaneous capture retries into one retained record', async () => {
      const f = await fixture();
      const results = await Promise.all([
        capturePurchaseAttribution(db, f.input, f.authorize, f.at),
        capturePurchaseAttribution(db, f.input, f.authorize, f.at),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([
        'captured',
        'existing',
      ]);
      expect(
        await db
          .select({ id: captures.id })
          .from(captures)
          .where(eq(captures.userId, f.scope.userId))
          .limit(2)
      ).toHaveLength(1);
    });
    it('serializes capture against withdrawal so no identity survives the withdrawal', async () => {
      const f = await fixture();
      await Promise.all([
        capturePurchaseAttribution(db, f.input, f.authorize, f.at),
        recordPurchaseAnalyticsConsent(
          db,
          {
            ...f.choice,
            commandId: crypto.randomUUID(),
            expectedRevision: f.decision.revision,
            status: 'denied',
          },
          f.at
        ),
      ]);
      expect(
        await readPurchaseAttribution(db, f.scope, policy, f.at)
      ).toBeNull();
      expect(
        await db
          .select({ id: captures.id })
          .from(captures)
          .where(eq(captures.userId, f.scope.userId))
          .limit(1)
      ).toHaveLength(0);
    });
    it('rejects policy drift, future sessions and expired sessions without inventing identity', async () => {
      const f = await fixture();
      await capturePurchaseAttribution(db, f.input, f.authorize, f.at);
      expect(
        await readPurchaseAttribution(
          db,
          f.scope,
          { ...policy, version: 'new' },
          f.at
        )
      ).toBeNull();
      expect(
        await capturePurchaseAttribution(
          db,
          { ...f.input, policy: { ...policy, version: 'new' } },
          f.authorize,
          f.at
        )
      ).toMatchObject({ reason: 'consent_missing' });
      expect(
        await capturePurchaseAttribution(
          db,
          {
            ...f.input,
            sessionId: String(Math.floor(f.at.getTime() / 1000) + 10),
          },
          f.authorize,
          f.at
        )
      ).toMatchObject({ reason: 'session_expired' });
      expect(
        await capturePurchaseAttribution(
          db,
          {
            ...f.input,
            sessionId: String(Math.floor(f.at.getTime() / 1000) - 86401),
          },
          f.authorize,
          f.at
        )
      ).toMatchObject({ reason: 'session_expired' });
    });
    it('expires identity within its actual session window and removes expired rows in a bounded sweep', async () => {
      const f = await fixture();
      await capturePurchaseAttribution(db, f.input, f.authorize, f.at);
      const later = new Date(f.at.getTime() + 86400000);
      expect(
        await readPurchaseAttribution(db, f.scope, policy, later)
      ).toBeNull();
      expect(await purgeExpiredPurchaseAttributions(db, later)).toBe(1);
      expect(await purgeExpiredPurchaseAttributions(db, later)).toBe(0);
    });
    it('exports only the actor records and scrubs them while preserving the permanent account fence', async () => {
      const f = await fixture(),
        other = await fixture();
      await capturePurchaseAttribution(db, f.input, f.authorize, f.at);
      await capturePurchaseAttribution(
        db,
        other.input,
        other.authorize,
        other.at
      );
      registerPurchaseAttributionPrivacy(db);
      registerPurchaseAttributionPrivacy(db);
      const bundle: Record<string, unknown> = {};
      await runGuard('user.export', f.scope.userId, bundle);
      const exported = JSON.stringify(bundle);
      expect(exported).toContain(f.input.clientId);
      expect(exported).not.toContain(other.scope.userId);
      await blockUserWrites(db, f.scope.userId);
      await runGuard('user.anonymize', f.scope.userId);
      expect(
        await readPurchaseAttribution(db, f.scope, policy, f.at)
      ).toBeNull();
      expect(
        await readPurchaseAttribution(db, other.scope, policy, other.at)
      ).not.toBeNull();
      await expect(
        capturePurchaseAttribution(db, f.input, f.authorize, f.at)
      ).rejects.toThrow('Account writes are blocked');
      await expect(
        recordPurchaseAnalyticsConsent(
          db,
          {
            ...f.choice,
            commandId: crypto.randomUUID(),
            expectedRevision: f.decision.revision,
          },
          f.at
        )
      ).rejects.toThrow('Account writes are blocked');
      const [fence] = await db
        .select()
        .from(userWriteFences)
        .where(eq(userWriteFences.userId, f.scope.userId))
        .limit(1);
      expect(fence?.blockedAt).toBeInstanceOf(Date);
    });
    it('refuses incomplete or missing installed privacy storage instead of omitting the data', async () => {
      const f = await fixture();
      registerPurchaseAttributionPrivacy(db);
      await db.execute(
        sql`ALTER TABLE public.saas_purchase_attributions RENAME TO purchase_attributions_missing_fixture`
      );
      try {
        await expect(
          runGuard('user.export', f.scope.userId, {})
        ).rejects.toThrow('storage is incomplete');
        await db.execute(
          sql`ALTER TABLE public.saas_purchase_analytics_consents RENAME TO purchase_consents_missing_fixture`
        );
        try {
          await expect(
            runGuard('user.export', f.scope.userId, {})
          ).rejects.toThrow('storage is missing');
          await expect(
            runGuard('user.anonymize', f.scope.userId)
          ).rejects.toThrow('storage is missing');
        } finally {
          await db.execute(
            sql`ALTER TABLE public.purchase_consents_missing_fixture RENAME TO saas_purchase_analytics_consents`
          );
        }
      } finally {
        await db.execute(
          sql`ALTER TABLE public.purchase_attributions_missing_fixture RENAME TO saas_purchase_attributions`
        );
      }
    });
    it('refuses oversized privacy exports without producing a partial bundle', async () => {
      const f = await fixture();
      const [base] = await db
        .select()
        .from(consents)
        .where(eq(consents.userId, f.scope.userId))
        .limit(1);
      if (!base) throw new Error('Missing fixture');
      for (let offset = 0; offset < 5000; offset += 500) {
        await db.insert(consents).values(
          Array.from({ length: 500 }, () => ({
            ...base,
            id: crypto.randomUUID(),
            siteId: crypto.randomUUID(),
            revision: crypto.randomUUID(),
            lastCommandId: crypto.randomUUID(),
          }))
        );
      }
      registerPurchaseAttributionPrivacy(db);
      const bundle: Record<string, unknown> = {};
      await expect(
        runGuard('user.export', f.scope.userId, bundle)
      ).rejects.toThrow('exceeds the supported bound');
      expect(bundle).toEqual({});
    });
    it('enforces immutable capture identity, scoped consent references and account write fences in SQL', async () => {
      const f = await fixture();
      const saved = await capturePurchaseAttribution(
        db,
        f.input,
        f.authorize,
        f.at
      );
      if (!('id' in saved) || typeof saved.id !== 'string')
        throw new Error('Missing capture');
      await expect(
        db
          .update(captures)
          .set({ nativePaymentId: crypto.randomUUID() })
          .where(eq(captures.id, saved.id))
      ).rejects.toThrow();
      await expect(
        db
          .update(captures)
          .set({ clientId: '456.1794355200' })
          .where(eq(captures.id, saved.id))
      ).rejects.toThrow();
      await expect(
        db
          .update(consents)
          .set({ status: 'denied' })
          .where(eq(consents.userId, f.scope.userId))
      ).rejects.toThrow();
      const [row] = await db
        .select()
        .from(captures)
        .where(eq(captures.id, saved.id))
        .limit(1);
      if (!row) throw new Error('Missing fixture');
      await expect(
        db.insert(captures).values({
          ...row,
          id: crypto.randomUUID(),
          checkoutId: crypto.randomUUID(),
          siteId: crypto.randomUUID(),
        })
      ).rejects.toThrow();
      await blockUserWrites(db, f.scope.userId);
      await expect(
        db.insert(captures).values({
          ...row,
          id: crypto.randomUUID(),
          checkoutId: crypto.randomUUID(),
        })
      ).rejects.toThrow();
    });
  }
);
