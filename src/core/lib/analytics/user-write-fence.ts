import { TRPCError } from '@trpc/server';
import { type SQL, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const ownerSchema = z.string().uuid();

/** This transaction must commit before session revocation or module cleanup begins. */
export async function blockUserWrites(
  db: DrizzleDB,
  value: string,
  erasure?: {
    mode: 'full' | 'pseudonymize';
    mayResume: boolean;
    requirePending?: boolean;
    authorize: (tx: DrizzleDBOrTx) => Promise<void>;
  }
): Promise<void> {
  const userId = ownerSchema.parse(value);
  await db.transaction(async (tx) => {
    if (erasure) {
      // Serialize confirmation with other writers before changing the fence.
      await tx.insert(userWriteFences).values({ userId }).onConflictDoNothing();
      const [current] = await tx
        .select({
          blocked: userWriteFences.blockedAt,
          mode: userWriteFences.erasureMode,
        })
        .from(userWriteFences)
        .where(eq(userWriteFences.userId, userId))
        .limit(1)
        .for('update');
      // A migration hold has no runtime mode. Never adopt it as an erasure request.
      if (
        !current ||
        (current.blocked
          ? !erasure.mayResume || current.mode !== erasure.mode
          : erasure.requirePending || current.mode !== null)
      )
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Account writes are blocked',
        });
      await erasure.authorize(tx);
    }
    await tx
      .insert(userWriteFences)
      .values({ userId, blockedAt: new Date(), erasureMode: erasure?.mode })
      .onConflictDoUpdate({
        target: userWriteFences.userId,
        set: {
          blockedAt: sql`coalesce(${userWriteFences.blockedAt}, now())`,
          ...(erasure ? { erasureMode: erasure.mode } : {}),
        },
      });
  });
}

/** Hold the account fence while publishing private bytes, without a provider call. */
export async function withUserWrite<T>(
  db: DrizzleDB,
  value: string,
  write: (tx: DrizzleDBOrTx) => Promise<T>
): Promise<T> {
  const userId = ownerSchema.parse(value);
  return db.transaction(async (tx) => {
    await lockUserWriteFence(tx, userId);
    return write(tx);
  });
}

/** Borrow a transaction already held by an atomic account operation. */
export async function lockUserWriteFence(
  tx: DrizzleDBOrTx,
  value: string
): Promise<void> {
  if ('$client' in tx)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Account fence requires a transaction',
    });
  const userId = ownerSchema.parse(value);
  await tx.insert(userWriteFences).values({ userId }).onConflictDoNothing();
  const [fence] = await tx
    .select({ blockedAt: userWriteFences.blockedAt })
    .from(userWriteFences)
    .where(eq(userWriteFences.userId, userId))
    .limit(1)
    .for('share');
  if (!fence || fence.blockedAt)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Account writes are blocked',
    });
}

export function userWritableCondition(userId: string | SQL): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM ${userWriteFences} WHERE ${userWriteFences.userId} = ${userId} AND ${userWriteFences.blockedAt} IS NOT NULL)`;
}

/** Trusted erasure writes only, never expose this scope through a customer mutation. */
export async function withUserErasureWrite<T>(
  db: DrizzleDB,
  value: string,
  write: (tx: DrizzleDBOrTx) => Promise<T>
): Promise<T> {
  const userId = ownerSchema.parse(value);
  return db.transaction(async (tx) => {
    const [fence] = await tx
      .select({ blockedAt: userWriteFences.blockedAt })
      .from(userWriteFences)
      .where(eq(userWriteFences.userId, userId))
      .limit(1);
    if (!fence?.blockedAt)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Account erasure has not started',
      });
    await tx.execute(
      sql`SELECT set_config('indigo.erasure_subject', ${userId}, true)`
    );
    return write(tx);
  });
}
