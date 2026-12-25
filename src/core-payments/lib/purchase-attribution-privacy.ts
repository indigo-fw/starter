import {
  purchaseAttributions as captures,
  purchaseAnalyticsConsents as consents,
  checkoutAnalyticsOrigins as origins,
} from './purchase-attribution-record';
import {
  purchaseDeliveries as deliveries,
  purchaseRefundReviews as reviews,
} from './purchase-delivery-record';
import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';

import { registerHook } from '@/core/lib/module/module-hooks';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import type { DrizzleDB } from '@/server/db';

assertServerRuntime();

async function ready(db: DrizzleDB) {
  const result = await db.execute<{
    captures: boolean;
    consents: boolean;
    registry: boolean;
    origins: boolean;
    deliveries: boolean;
    corrections: boolean;
  }>(sql`SELECT
    to_regclass('public.saas_purchase_attributions') IS NOT NULL AS captures,
    to_regclass('public.saas_purchase_analytics_consents') IS NOT NULL AS consents,
    to_regclass('drizzle.indigo_module_migrations') IS NOT NULL AS registry,
    to_regclass('public.saas_checkout_analytics_origins') IS NOT NULL AS origins,
    to_regclass('public.saas_purchase_deliveries') IS NOT NULL AS deliveries,
 to_regclass('public.saas_purchase_refund_reviews') IS NOT NULL AS corrections`);
  const row = result[0];
  if (
    !row ||
    row.captures !== row.consents ||
    (row.origins && !row.captures) ||
    (row.deliveries && !row.origins) ||
    (row.corrections && !row.deliveries)
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Purchase attribution privacy storage is incomplete',
    });
  if (row.registry) {
    const installed = await db.execute<{
      migration_id: string;
    }>(sql`SELECT migration_id FROM drizzle.indigo_module_migrations WHERE module_id='core-payments'
      AND migration_id IN ('0001_purchase_attribution','0002_checkout_analytics_origins','0003_purchase_delivery','0004_purchase_refund_review') LIMIT 5`);
    if (
      (!row.captures &&
        installed.some(
          (r) => r.migration_id === '0001_purchase_attribution'
        )) ||
      (!row.origins &&
        installed.some(
          (r) => r.migration_id === '0002_checkout_analytics_origins'
        )) ||
      (!row.deliveries &&
        installed.some((r) => r.migration_id === '0003_purchase_delivery')) ||
      (!row.corrections &&
        installed.some((r) => r.migration_id === '0004_purchase_refund_review'))
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Installed purchase attribution privacy storage is missing',
      });
  }
  return row.captures
    ? {
        origins: row.origins,
        deliveries: row.deliveries,
        corrections: row.corrections,
      }
    : null;
}

/** Always-on when storage is installed, including after tracking is disabled. */
export function registerPurchaseAttributionPrivacy(db: DrizzleDB): () => void {
  const exportHook = registerHook(
    'user.export',
    async (userId, bundle) => {
      const storage = await ready(db);
      if (!storage) return;
      const [decisions, attributions] = await Promise.all([
        db
          .select()
          .from(consents)
          .where(eq(consents.userId, userId))
          .limit(5001),
        db
          .select()
          .from(captures)
          .where(eq(captures.userId, userId))
          .limit(5001),
      ]);
      if (decisions.length > 5000 || attributions.length > 5000)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Purchase attribution export exceeds the supported bound',
        });
      const checkoutOrigins = storage.origins
        ? await db
            .select()
            .from(origins)
            .where(eq(origins.userId, userId))
            .limit(5001)
        : undefined;
      if (checkoutOrigins && checkoutOrigins.length > 5000)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Purchase attribution export exceeds the supported bound',
        });
      const purchaseDeliveries = storage.deliveries
        ? await db
            .select({
              transactionId: deliveries.transactionId,
              captureId: deliveries.captureId,
              state: deliveries.state,
              finishedAt: deliveries.finishedAt,
              expiresAt: deliveries.expiresAt,
            })
            .from(deliveries)
            .innerJoin(captures, eq(deliveries.captureId, captures.id))
            .where(eq(captures.userId, userId))
            .limit(5001)
        : undefined;
      if (purchaseDeliveries && purchaseDeliveries.length > 5000)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Purchase delivery export exceeds the supported bound',
        });
      const corrections = storage.corrections
        ? await db
            .select({
              transactionId: reviews.transactionId,
              state: reviews.state,
              reservedAt: reviews.reservedAt,
              finishedAt: reviews.finishedAt,
            })
            .from(reviews)
            .innerJoin(
              deliveries,
              eq(deliveries.transactionId, reviews.transactionId)
            )
            .innerJoin(captures, eq(deliveries.captureId, captures.id))
            .where(eq(captures.userId, userId))
            .limit(5001)
        : [];
      if (corrections.length > 5000)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Purchase correction export exceeds the supported bound',
        });
      bundle.purchaseAnalytics = {
        ...(corrections.length ? { corrections } : {}),
        decisions,
        attributions,
        ...(checkoutOrigins ? { checkoutOrigins } : {}),
        ...(purchaseDeliveries ? { deliveries: purchaseDeliveries } : {}),
      };
    },
    { id: 'core-payments.purchase-attribution-export' }
  );
  const eraseHook = registerHook(
    'user.anonymize',
    async (userId) => {
      const storage = await ready(db);
      if (!storage) return;
      await db.transaction(async (tx) => {
        if (storage.origins)
          await tx.delete(origins).where(eq(origins.userId, userId));
        await tx.delete(captures).where(eq(captures.userId, userId));
        await tx.delete(consents).where(eq(consents.userId, userId));
      });
    },
    { id: 'core-payments.purchase-attribution-erasure' }
  );
  return () => {
    exportHook();
    eraseHook();
  };
}
