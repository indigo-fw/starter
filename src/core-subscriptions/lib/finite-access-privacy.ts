import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { saasExistingCancellations } from '@/core-subscriptions/schema/existing-billing';
import {
  saasBillingContinuity,
  saasFinitePlanAccess,
} from '@/core-subscriptions/schema/finite-access';
import { withUserErasureWrite } from '@/core/lib/analytics/user-write-fence';
import { registerHook } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';

/** Full bounded portability, never an undocumented first-page export. */
export async function exportFiniteAccess(value: string) {
  const userId = z.string().uuid().parse(value);
  return db.transaction(
    async (tx) => {
      const result: Record<
        'finiteAccess' | 'billingContinuity' | 'existingCancellations',
        Record<string, unknown>[]
      > = {
        finiteAccess: [],
        billingContinuity: [],
        existingCancellations: [],
      };
      const [metadata] = await tx.execute<{ present: boolean }>(
        sql`SELECT to_regclass('public.saas_existing_cancellations') IS NOT NULL present LIMIT 1`
      );
      for (const kind of [
        'finiteAccess',
        'billingContinuity',
        ...(metadata?.present ? ['existingCancellations' as const] : []),
      ] as const) {
        let after: string | undefined;
        for (;;) {
          const columns =
            kind === 'finiteAccess'
              ? sql`id,source_key,plan_id,state,valid_from,valid_until,review_after,observed_at,evidence_sha256,enabled_at,ended_at,end_evidence_sha256,native_successor_at,native_successor_id,created_at`
              : kind === 'billingContinuity'
                ? sql`id,source_key,state,evidence_sha256,released_at,release_evidence_sha256,created_at`
                : sql`id,continuity_id,state,evidence_sha256,response_sha256,created_at,updated_at`;
          const table =
            kind === 'finiteAccess'
              ? saasFinitePlanAccess
              : kind === 'billingContinuity'
                ? saasBillingContinuity
                : saasExistingCancellations;
          const rows = await tx.execute<Record<string, unknown>>(
            sql`SELECT ${columns} FROM ${table} WHERE user_id=${userId} ${after ? sql`AND id>${after}::uuid` : sql``} ORDER BY id LIMIT 250`
          );
          result[kind].push(...rows);
          if (result[kind].length > 10000)
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message:
                'Finite access portability needs an offline export; no records were silently truncated',
            });
          if (rows.length < 250) break;
          after = z.string().uuid().parse(rows.at(-1)?.id);
        }
      }
      return result;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

/** Removing personal access never releases the independent unresolved collection ownership. */
export async function eraseFiniteAccessIdentity(value: string) {
  const userId = z.string().uuid().parse(value);
  await withUserErasureWrite(db, userId, async (tx) => {
    await tx
      .delete(saasFinitePlanAccess)
      .where(eq(saasFinitePlanAccess.userId, userId));
    await tx
      .update(saasBillingContinuity)
      .set({ userId: null })
      .where(eq(saasBillingContinuity.userId, userId));
    const [metadata] = await tx.execute<{ present: boolean }>(
      sql`SELECT to_regclass('public.saas_existing_cancellations') IS NOT NULL present LIMIT 1`
    );
    if (metadata?.present)
      await tx
        .update(saasExistingCancellations)
        .set({ userId: null })
        .where(eq(saasExistingCancellations.userId, userId));
  });
}

export function registerFiniteAccessPrivacy() {
  registerHook(
    'user.export',
    async (userId, bundle) => {
      const result = await exportFiniteAccess(userId);
      bundle.finitePlanAccess = result.finiteAccess;
      bundle.billingContinuity = result.billingContinuity;
      bundle.existingBillingCancellations = result.existingCancellations;
    },
    { id: 'core-subscriptions.finite-access.export' }
  );
  registerHook('user.anonymize', eraseFiniteAccessIdentity, {
    id: 'core-subscriptions.finite-access.erase',
  });
}
