import { getPrivateBlobStore } from './private-backend';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, gt, not, sql } from 'drizzle-orm';
import { z } from 'zod';

import { withUserErasureWrite } from '@/core/lib/analytics/user-write-fence';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { privateBlobClaims } from '@/server/db/schema/private-blob-claims';

export interface PrivateBlobDisposalStore {
  /** Must reject unavailable storage; only confirmed absence counts as success. */
  deleteIfExists(key: string): Promise<void>;
}
const ownerSchema = z.object({
  userId: z.string().uuid(),
  scope: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/),
});

/** Trusted cleanup only. The caller checks its retained graph, including pre-tracking references. */
export async function releaseOwnedPrivateBlobClaims(input: {
  db: DrizzleDB;
  userId: string;
  scope: string;
  references: (
    tx: DrizzleDBOrTx,
    key: string
  ) => Promise<{ owner: boolean; retained: boolean }>;
  store?: PrivateBlobDisposalStore;
}): Promise<{ deleted: number; retained: number; pending: number }> {
  const { userId, scope } = ownerSchema.parse(input);
  const store = input.store ?? getPrivateBlobStore();
  const ownerCondition = and(
    eq(privateBlobClaims.userId, userId),
    eq(privateBlobClaims.scope, scope)
  );
  const result = { deleted: 0, retained: 0, pending: 0 };
  await withUserErasureWrite(input.db, userId, async () => undefined);
  let after: string | undefined;
  for (;;) {
    const page = await input.db
      .select({ key: privateBlobClaims.key })
      .from(privateBlobClaims)
      .where(
        and(
          ownerCondition,
          after ? gt(privateBlobClaims.key, after) : undefined
        )
      )
      .orderBy(asc(privateBlobClaims.key))
      .limit(500);
    for (const { key } of page) {
      const outcome = await withUserErasureWrite(
        input.db,
        userId,
        async (tx) => {
          // Same lock as publication, across all owners and module scopes in this volume.
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtext('private-blob'), hashtext(${key}))`
          );
          const claimCondition = and(
            ownerCondition,
            eq(privateBlobClaims.key, key)
          );
          const [claim] = await tx
            .select({ key: privateBlobClaims.key })
            .from(privateBlobClaims)
            .where(claimCondition)
            .limit(1);
          if (!claim) return null;
          const refs = await input.references(tx, key);
          if (refs.owner) return 'pending' as const;
          const [other] = await tx
            .select({ key: privateBlobClaims.key })
            .from(privateBlobClaims)
            .where(
              and(
                eq(privateBlobClaims.key, key),
                not(
                  sql`(${privateBlobClaims.userId} = ${userId} AND ${privateBlobClaims.scope} = ${scope})`
                )
              )
            )
            .limit(1);
          const retained = refs.retained || !!other;
          if (!retained) {
            try {
              await store.deleteIfExists(key);
            } catch (cause) {
              throw new TRPCError({
                code: 'PRECONDITION_FAILED',
                message: 'Private file deletion could not be confirmed',
                cause,
              });
            }
          }
          // Commit only after acknowledged removal or proof of another retained reference.
          // A crash before commit leaves the claim; retry accepts confirmed file absence.
          await tx.delete(privateBlobClaims).where(claimCondition);
          return retained ? ('retained' as const) : ('deleted' as const);
        }
      );
      if (outcome) result[outcome]++;
    }
    if (page.length < 500) return result;
    after = page.at(-1)?.key;
  }
}
