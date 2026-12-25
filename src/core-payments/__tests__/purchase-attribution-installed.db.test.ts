import { MODULE_DATABASE_MIGRATIONS } from '../database/manifest';
import {
  capturePurchaseAttribution,
  readPurchaseAttribution,
  recordPurchaseAnalyticsConsent,
} from '../lib/purchase-attribution';
import { registerPurchaseAttributionPrivacy } from '../lib/purchase-attribution-privacy';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';

import { saasSubscriptionCheckouts as checkouts } from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind,
  CheckoutPaymentStatus,
  SubscriptionCheckoutStatus,
} from '@/core-subscriptions/types/checkout';
import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { prepareModuleDatabaseMigrations } from '@/core/lib/module/database-plan';
import { assertModuleDatabaseReady } from '@/core/lib/module/database-runner';
import { clearHooks, runGuard } from '@/core/lib/module/module-hooks';
import { MODULE_DATABASE_DEFINITIONS } from '@/generated/module-database';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

describe.skipIf(
  process.env.INDIGO_PURCHASE_ATTRIBUTION_INSTALLED_FIXTURE !== 'true'
)('normally installed purchase attribution', () => {
  afterAll(async () => {
    clearHooks();
    await db.$client.end({ timeout: 5 });
  });
  it('uses the normal selected manifest and passes read-only readiness after installation', async () => {
    expect(
      MODULE_DATABASE_DEFINITIONS.find((entry) => entry.id === 'core-payments')
        ?.migrations
    ).toEqual(MODULE_DATABASE_MIGRATIONS);
    const plan = prepareModuleDatabaseMigrations(
      process.cwd(),
      MODULE_DATABASE_DEFINITIONS
    );
    await assertModuleDatabaseReady(db.$client, plan);
    const [receipt] = await db.$client.unsafe<{ sha256: string }[]>(
      "SELECT sha256 FROM drizzle.indigo_module_migrations WHERE module_id='core-payments' AND migration_id='0001_purchase_attribution' LIMIT 1"
    );
    expect(receipt?.sha256).toBe(
      '6c9fb201f537dcf0f0bfe3663cb5dc0196f9ad38587ff71916ed83c0ae3ea796'
    );
    const [triggers] = await db.$client.unsafe<{ total: number }[]>(
      "SELECT count(*)::integer AS total FROM pg_trigger WHERE tgrelid IN ('public.saas_purchase_analytics_consents'::regclass,'public.saas_purchase_attributions'::regclass) AND NOT tgisinternal AND tgenabled='O'"
    );
    expect(triggers?.total).toBe(4);
  });
  it('runs actual capture, withdrawal and privacy through normally installed tables', async () => {
    const userId = crypto.randomUUID(),
      orgId = crypto.randomUUID();
    const scope = {
      userId,
      organizationId: orgId,
      deploymentId: crypto.randomUUID(),
      siteId: crypto.randomUUID(),
      measurementId: 'G-SYNTHETIC1',
      checkoutKind: 'subscription' as const,
      checkoutId: crypto.randomUUID(),
    };
    const policy = {
      version: 'installed-fixture',
      categories: ['necessary', 'analytics'],
    };
    await db.insert(user).values({
      id: userId,
      name: 'Installed attribution fixture',
      email: userId + '@example.invalid',
    });
    await db.insert(organization).values({
      id: orgId,
      name: 'Installed attribution account',
      slug: orgId,
    });
    try {
      await db.insert(checkouts).values({
        id: scope.checkoutId,
        userId,
        organizationId: orgId,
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
      const grant = await recordPurchaseAnalyticsConsent(db, {
        scope: consentScope,
        commandId: crypto.randomUUID(),
        expectedRevision: null,
        status: 'granted',
        policy,
      });
      const captured = await capturePurchaseAttribution(
        db,
        {
          scope,
          consentRevision: grant.revision,
          policy,
          clientId: '123.1794355200',
          sessionId: String(Math.floor(Date.now() / 1000)),
        },
        async (tx, candidate) => {
          const [row] = await tx
            .select({ id: checkouts.id })
            .from(checkouts)
            .where(
              and(
                eq(checkouts.id, candidate.checkoutId),
                eq(checkouts.userId, candidate.userId),
                eq(checkouts.organizationId, candidate.organizationId),
                eq(checkouts.kind, candidate.checkoutKind)
              )
            )
            .limit(1);
          return !!row;
        }
      );
      expect(captured.status).toBe('captured');
      expect(await readPurchaseAttribution(db, scope, policy)).not.toBeNull();
      await recordPurchaseAnalyticsConsent(db, {
        scope: consentScope,
        commandId: crypto.randomUUID(),
        expectedRevision: grant.revision,
        status: 'denied',
        policy,
      });
      expect(await readPurchaseAttribution(db, scope, policy)).toBeNull();
      clearHooks();
      registerPurchaseAttributionPrivacy(db);
      const bundle: Record<string, unknown> = {};
      await runGuard('user.export', userId, bundle);
      expect(JSON.stringify(bundle)).toContain('denied');
      await blockUserWrites(db, userId);
      await runGuard('user.anonymize', userId);
      const empty: Record<string, unknown> = {};
      await runGuard('user.export', userId, empty);
      expect(empty.purchaseAnalytics).toEqual({
        decisions: [],
        attributions: [],
        checkoutOrigins: [],
        deliveries: [],
      });
    } finally {
      clearHooks();
      await db.delete(user).where(eq(user.id, userId));
      await db.delete(organization).where(eq(organization.id, orgId));
      await db
        .delete(userWriteFences)
        .where(eq(userWriteFences.userId, userId));
    }
  });
});
