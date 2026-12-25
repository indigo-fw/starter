import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { DrizzleDBOrTx } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const uuid = z.string().uuid();
const time = z.number().int().min(0).max(8640000000000000);
const lifecycleSchema = z
  .object({
    userId: uuid,
    origin: z.enum(['native', 'imported']),
    anonymous: z.boolean(),
    registeredAt: time.nullable(),
    registrationId: uuid.nullable(),
  })
  .strict();
export type UserLifecycle = z.infer<typeof lifecycleSchema>;

function unavailable(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Account lifecycle needs reconciliation',
  });
}
function transaction(tx: DrizzleDBOrTx): void {
  if ('$client' in tx) unavailable();
}
function checked(value: unknown, now: number): UserLifecycle {
  const parsed = lifecycleSchema.safeParse(value);
  if (!parsed.success || !time.safeParse(now).success) unavailable();
  const row = parsed.data;
  if (
    (row.registeredAt !== null && row.registeredAt > now) ||
    (row.registeredAt === null) !== (row.registrationId === null) ||
    (row.anonymous && row.registeredAt !== null) ||
    (row.origin === 'native' && !row.anonymous && row.registeredAt === null)
  )
    unavailable();
  return row;
}

/** Called only by trusted creation code. Better Auth writes these fields in its user INSERT. */
export function nativeUserLifecycleFields(anonymous = false, now = Date.now()) {
  if (typeof anonymous !== 'boolean' || !time.safeParse(now).success)
    unavailable();
  return {
    identityOrigin: 'native' as const,
    isAnonymous: anonymous,
    registeredAt: anonymous ? null : new Date(now),
    registrationId: anonymous ? null : crypto.randomUUID(),
  };
}

async function account(tx: DrizzleDBOrTx, userId: string, write = false) {
  transaction(tx);
  uuid.parse(userId);
  const query = tx
    .select({
      id: user.id,
      observedAt: sql<number>`floor(extract(epoch FROM clock_timestamp()) * 1000)::double precision`,
      origin: user.identityOrigin,
      anonymous: user.isAnonymous,
      registeredAt: user.registeredAt,
      registrationId: user.registrationId,
      banned: sql<boolean>`${user.banned} AND (${user.banExpires} IS NULL OR ${user.banExpires} > now())`,
      blocked: sql<boolean>`EXISTS (SELECT 1 FROM ${userWriteFences} WHERE ${userWriteFences.userId} = ${userId} AND ${userWriteFences.blockedAt} IS NOT NULL)`,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  const [row] = await query.for(write ? 'update' : 'share', { of: user });
  if (!row || row.banned || row.blocked)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Account lifecycle is unavailable',
    });
  return row;
}
type Account = Awaited<ReturnType<typeof account>>;
function projection(row: Account, now = row.observedAt) {
  return checked(
    {
      userId: row.id,
      origin: row.origin,
      anonymous: row.anonymous,
      registeredAt: row.registeredAt?.getTime() ?? null,
      registrationId: row.registrationId,
    },
    now
  );
}
/** Read-only, no auth-link inference, cache, external request or additional connection. */
export async function readUserLifecycle(
  tx: DrizzleDBOrTx,
  userId: string,
  now?: number
): Promise<UserLifecycle> {
  return projection(await account(tx, userId), now);
}
async function writable(tx: DrizzleDBOrTx, userId: string) {
  transaction(tx);
  uuid.parse(userId);
  await tx.insert(userWriteFences).values({ userId }).onConflictDoNothing();
  const [fence] = await tx
    .select({ blocked: userWriteFences.blockedAt })
    .from(userWriteFences)
    .where(eq(userWriteFences.userId, userId))
    .limit(1)
    .for('share');
  if (!fence || fence.blocked)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Account writes are blocked',
    });
  return account(tx, userId, true);
}

/** Trusted import only. The project must verify immutable source/checkpoint/owner evidence before calling. */
export async function initializeImportedUserLifecycle(
  tx: DrizzleDBOrTx,
  input: {
    userId: string;
    anonymous: boolean;
    registeredAt: number | null;
    registrationId: string | null;
  }
): Promise<UserLifecycle> {
  const expected = checked({ ...input, origin: 'imported' }, Date.now());
  const row = await writable(tx, input.userId);
  if (
    row.origin !== null ||
    row.anonymous !== null ||
    row.registeredAt !== null ||
    row.registrationId !== null
  ) {
    const current = projection(row);
    if (JSON.stringify(current) !== JSON.stringify(expected))
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Imported account lifecycle changed',
      });
    return current;
  }
  await tx
    .update(user)
    .set({
      identityOrigin: 'imported',
      isAnonymous: expected.anonymous,
      registeredAt:
        expected.registeredAt === null ? null : new Date(expected.registeredAt),
      registrationId: expected.registrationId,
    })
    .where(eq(user.id, expected.userId));
  return readUserLifecycle(tx, expected.userId);
}

/** Commit actual credential conversion and the first registration together. Caller commits or rolls back this transaction. */
export async function registerGuestUser(
  tx: DrizzleDBOrTx,
  input: { userId: string; registrationId: string },
  persistCredentials: (tx: DrizzleDBOrTx) => Promise<void>
): Promise<UserLifecycle> {
  uuid.parse(input.registrationId);
  if (typeof persistCredentials !== 'function') unavailable();
  const row = await writable(tx, input.userId);
  const current = projection(row);
  if (!current.anonymous) {
    if (current.registrationId !== input.registrationId)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Account is already registered',
      });
    return current;
  }
  await persistCredentials(tx);
  await tx
    .update(user)
    .set({
      isAnonymous: false,
      registrationId: input.registrationId,
      registeredAt: sql`date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')`,
    })
    .where(eq(user.id, input.userId));
  return readUserLifecycle(tx, input.userId);
}

/** Trusted migration only: caller proves original guest ownership and the actual historical source event. */
export async function registerImportedGuestUser(
  tx: DrizzleDBOrTx,
  input: { userId: string; registrationId: string; registeredAt: number },
  persistCredentials: (tx: DrizzleDBOrTx) => Promise<void>
): Promise<UserLifecycle> {
  const parsed = z
    .object({ userId: uuid, registrationId: uuid, registeredAt: time })
    .strict()
    .parse(input);
  if (typeof persistCredentials !== 'function') unavailable();
  const row = await writable(tx, parsed.userId);
  const current = projection(row);
  const expected = checked(
    { ...parsed, origin: 'imported', anonymous: false },
    row.observedAt
  );
  if (current.origin !== 'imported') unavailable();
  if (!current.anonymous) {
    if (
      current.registrationId !== expected.registrationId ||
      current.registeredAt !== expected.registeredAt
    )
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Imported registration evidence changed',
      });
    return current;
  }
  await persistCredentials(tx);
  await tx
    .update(user)
    .set({
      isAnonymous: false,
      registrationId: expected.registrationId,
      registeredAt: new Date(parsed.registeredAt),
    })
    .where(eq(user.id, parsed.userId));
  return readUserLifecycle(tx, parsed.userId);
}
