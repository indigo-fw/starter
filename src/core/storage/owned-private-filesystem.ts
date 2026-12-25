import { getPrivateBlobStore } from './private-backend';
import {
  MAX_PRIVATE_BLOB_BYTES,
  type PrivateBlobRange,
  type PrivateBlobStore,
} from './private-filesystem';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { privateBlobClaims } from '@/server/db/schema/private-blob-claims';

const keySchema = z.string().regex(/^[a-f0-9]{64}$/);
const identitySchema = z.object({
  userId: z.string().uuid(),
  scope: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/),
});

/** Guard callbacks use only this borrowed transaction and never acquire higher-order domain locks. */
export type PrivateBlobPublicationGuard = (
  tx: DrizzleDBOrTx,
  key: string
) => Promise<void>;
export interface PrivateBlobPublicationFence {
  assert: PrivateBlobPublicationGuard;
  /** Resource advisory locks only, before the private-blob lock. */
  lock?: (tx: DrizzleDBOrTx) => Promise<void>;
}

/** One registry per deployment/private volume; reads still need caller authorization. */
export class OwnedPrivateBlobStore implements PrivateBlobStore {
  private readonly identity: z.infer<typeof identitySchema>;
  constructor(
    private readonly db: DrizzleDB,
    identity: z.infer<typeof identitySchema>,
    private readonly store: PrivateBlobStore = getPrivateBlobStore(),
    private readonly publicationGuard?: PrivateBlobPublicationGuard,
    private readonly publicationLock?: (tx: DrizzleDBOrTx) => Promise<void>
  ) {
    this.identity = identitySchema.parse(identity);
  }

  private async retain<T>(key: string, publish: () => Promise<T>): Promise<T> {
    keySchema.parse(key);
    // Commit before touching disk. A crash or failed downstream DB write leaves a cleanup claim.
    await withUserWrite(this.db, this.identity.userId, async (tx) => {
      await this.publicationLock?.(tx);
      if (this.publicationGuard) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext('private-blob'), hashtext(${key}))`
        );
        await this.publicationGuard(tx, key);
      }
      await tx
        .insert(privateBlobClaims)
        .values({ ...this.identity, key })
        .onConflictDoNothing();
    });
    return withUserWrite(this.db, this.identity.userId, async (tx) => {
      await this.publicationLock?.(tx);
      // All future disposal must use this same lock, across users and module scopes.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('private-blob'), hashtext(${key}))`
      );
      await this.publicationGuard?.(tx, key);
      const [claim] = await tx
        .select({ key: privateBlobClaims.key })
        .from(privateBlobClaims)
        .where(
          and(
            eq(privateBlobClaims.userId, this.identity.userId),
            eq(privateBlobClaims.scope, this.identity.scope),
            eq(privateBlobClaims.key, key)
          )
        )
        .limit(1);
      if (!claim)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Private file reservation was removed',
        });
      return publish();
    });
  }

  async put(bytes: Buffer) {
    if (!bytes.length || bytes.length > MAX_PRIVATE_BLOB_BYTES)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Private blob size is invalid',
      });
    const content = Buffer.from(bytes);
    const key = createHash('sha256').update(content).digest('hex');
    return this.retain(key, async () => {
      const saved = await this.store.put(content);
      if (saved.key !== key || saved.size !== content.length)
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Private storage publication mismatch',
        });
      return saved;
    });
  }

  // Resumed journals written before tracking also acquire a durable claim.
  stat(key: string) {
    return this.retain(key, () => this.store.stat(key));
  }
  read(key: string, range?: PrivateBlobRange) {
    return this.store.read(key, range);
  }
  async delete(_key: string): Promise<void> {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'Private files require retained-reference reconciliation before disposal',
    });
  }
}

/** Named factory fails closed when a resource module is paired with an older core. */
export function createGuardedPrivateBlobStore(
  db: DrizzleDB,
  identity: z.infer<typeof identitySchema>,
  guard: PrivateBlobPublicationGuard | PrivateBlobPublicationFence,
  store?: PrivateBlobStore
): OwnedPrivateBlobStore {
  if (
    typeof guard !== 'function' &&
    (!guard || typeof guard.assert !== 'function')
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'A private publication guard is required',
    });
  return new OwnedPrivateBlobStore(
    db,
    identity,
    store,
    typeof guard === 'function' ? guard : guard.assert,
    typeof guard === 'function' ? undefined : guard.lock
  );
}
