import { saasExistingCancellations } from '../schema/existing-billing';
import { saasBillingContinuity } from '../schema/finite-access';
import {
  BillingContinuityState,
  ExistingCancellationState,
} from '../types/finite-access';
import {
  type ExistingBillerAdapter,
  type ExistingBillerHandover,
  type ExistingBillingRequest,
  existingBillerHandover,
  existingBillingDigest,
  existingBillingRefusal,
  existingBillingRequest,
  existingBillingScope,
  existingCancellationResponse,
} from './existing-billing-contract';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { readUserLifecycle } from '@/core/lib/auth/user-lifecycle';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

type Scope = z.infer<typeof existingBillingScope>;
async function lockScope(tx: DrizzleDBOrTx, input: Scope) {
  if ('$client' in tx) existingBillingRefusal();
  const scope = existingBillingScope.parse(input);
  const [fence] = await tx
    .select({ blockedAt: userWriteFences.blockedAt })
    .from(userWriteFences)
    .where(eq(userWriteFences.userId, scope.userId))
    .limit(1)
    .for('share');
  if (!fence || fence.blockedAt !== null) existingBillingRefusal();
  const life = await readUserLifecycle(tx, scope.userId);
  if (life.anonymous || life.registeredAt === null) existingBillingRefusal();
  const [org] = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, scope.organizationId))
    .limit(1)
    .for('no key update');
  if (!org) existingBillingRefusal();
  const members = await tx
    .select({ userId: member.userId, role: member.role })
    .from(member)
    .where(eq(member.organizationId, scope.organizationId))
    .limit(2)
    .for('share');
  if (
    members.length !== 1 ||
    members[0]?.userId !== scope.userId ||
    members[0]?.role !== 'owner'
  )
    existingBillingRefusal();
  return scope;
}
async function held(tx: DrizzleDBOrTx, scope: Scope, id?: string) {
  const rows = await tx
    .select()
    .from(saasBillingContinuity)
    .where(
      and(
        eq(saasBillingContinuity.organizationId, scope.organizationId),
        eq(saasBillingContinuity.userId, scope.userId),
        id
          ? eq(saasBillingContinuity.id, id)
          : eq(saasBillingContinuity.state, BillingContinuityState.HELD)
      )
    )
    .limit(2)
    .for('update');
  if (rows.length !== 1 || !rows[0]) existingBillingRefusal();
  return rows[0];
}
async function readIntent(tx: DrizzleDBOrTx, continuityId: string) {
  const rows = await tx
    .select()
    .from(saasExistingCancellations)
    .where(eq(saasExistingCancellations.continuityId, continuityId))
    .limit(2)
    .for('update');
  if (rows.length > 1) existingBillingRefusal();
  return rows[0];
}
function requestFrom(
  row: typeof saasExistingCancellations.$inferSelect,
  hold: typeof saasBillingContinuity.$inferSelect
): ExistingBillingRequest {
  if (
    row.userId !== hold.userId ||
    row.organizationId !== hold.organizationId ||
    row.evidenceSha256 !== hold.evidenceSha256
  )
    existingBillingRefusal();
  return Object.freeze(
    existingBillingRequest.parse({
      id: row.id,
      userId: row.userId,
      organizationId: row.organizationId,
      continuityId: hold.id,
      sourceKey: hold.sourceKey,
      evidenceSha256: hold.evidenceSha256,
    })
  );
}
/** One durable intent per agreement. Different client UUIDs cannot create duplicate source cancellations. */
export async function reserveExistingCancellation(
  tx: DrizzleDBOrTx,
  input: Scope,
  requestId: string
) {
  const scope = await lockScope(tx, input),
    hold = await held(tx, scope);
  z.string().uuid().parse(requestId);
  const previous = await readIntent(tx, hold.id);
  if (previous)
    return {
      request: requestFrom(previous, hold),
      state: previous.state,
      replay: true,
    };
  const [row] = await tx
    .insert(saasExistingCancellations)
    .values({
      id: requestId,
      continuityId: hold.id,
      ...scope,
      evidenceSha256: hold.evidenceSha256,
      state: ExistingCancellationState.REQUESTED,
    })
    .returning();
  if (!row) existingBillingRefusal();
  return { request: requestFrom(row, hold), state: row.state, replay: false };
}
export async function readExistingBillingRequest(
  tx: DrizzleDBOrTx,
  input: Scope,
  requestId: string
) {
  const scope = await lockScope(tx, input);
  z.string().uuid().parse(requestId);
  const [intent] = await tx
    .select()
    .from(saasExistingCancellations)
    .where(
      and(
        eq(saasExistingCancellations.id, requestId),
        eq(saasExistingCancellations.organizationId, scope.organizationId),
        eq(saasExistingCancellations.userId, scope.userId)
      )
    )
    .limit(1)
    .for('share');
  if (!intent) existingBillingRefusal();
  const hold = await held(tx, scope, intent.continuityId);
  return requestFrom(intent, hold);
}
async function recordResponse(
  tx: DrizzleDBOrTx,
  request: ExistingBillingRequest,
  input: unknown
) {
  const scope = await lockScope(tx, {
      userId: request.userId,
      organizationId: request.organizationId,
    }),
    hold = await held(tx, scope, request.continuityId),
    row = await readIntent(tx, hold.id);
  if (
    !row ||
    existingBillingDigest(requestFrom(row, hold)) !==
      existingBillingDigest(request)
  )
    existingBillingRefusal();
  const response = existingCancellationResponse.parse(input);
  // A later network/poll failure cannot undo a confirmed cancellation. It still never releases the hold.
  if (row.state === ExistingCancellationState.CONFIRMED)
    return { state: row.state };
  await tx
    .update(saasExistingCancellations)
    .set({
      state: response.state,
      responseSha256: response.evidenceSha256,
      updatedAt: sql`clock_timestamp() AT TIME ZONE 'UTC'`,
    })
    .where(eq(saasExistingCancellations.id, row.id));
  return { state: response.state };
}
/** Operator import only: the verifier must authenticate the independently produced request-bound completion. Never expose this as a customer mutation. */
export async function recordVerifiedExistingCancellation(
  tx: DrizzleDBOrTx,
  request: ExistingBillingRequest,
  input: unknown,
  verify: (
    tx: DrizzleDBOrTx,
    request: ExistingBillingRequest,
    response: ReturnType<typeof existingCancellationResponse.parse>
  ) => Promise<boolean>
) {
  await lockScope(tx, {
    userId: request.userId,
    organizationId: request.organizationId,
  });
  const response = existingCancellationResponse.parse(input);
  if ((await verify(tx, request, response)) !== true) existingBillingRefusal();
  return recordResponse(tx, request, response);
}
/** Never holds account locks across network I/O. Uncertain dispatch remains pending and is observed under the original UUID. */
export async function cancelExistingMembership(
  database: DrizzleDB,
  input: Scope,
  requestId: string,
  adapter: ExistingBillerAdapter,
  authorize?: (tx: DrizzleDBOrTx) => Promise<void>
) {
  const reservation = await database.transaction(async (tx) => {
    const intent = await reserveExistingCancellation(tx, input, requestId);
    // Keep the existing account lock order. A revoked browser rolls back the intent before dispatch.
    if (authorize) await authorize(tx);
    return intent;
  });
  if (reservation.state === ExistingCancellationState.CONFIRMED)
    return {
      id: reservation.request.id,
      state: ExistingCancellationState.CONFIRMED,
    };
  let response;
  try {
    response = existingCancellationResponse.parse(
      await (reservation.replay
        ? adapter.observe(reservation.request)
        : adapter.cancel(reservation.request))
    );
  } catch {
    response = {
      state: ExistingCancellationState.PENDING,
      evidenceSha256: existingBillingDigest({
        id: reservation.request.id,
        state: 'unknown',
      }),
    };
  }
  const result = await database.transaction((tx) =>
    recordResponse(tx, reservation.request, response)
  );
  return { id: reservation.request.id, ...result };
}
export async function readExistingCancellation(
  tx: DrizzleDBOrTx,
  input: Scope
) {
  const scope = await lockScope(tx, input),
    holds = await tx
      .select()
      .from(saasBillingContinuity)
      .where(
        and(
          eq(saasBillingContinuity.organizationId, scope.organizationId),
          eq(saasBillingContinuity.userId, scope.userId)
        )
      )
      .limit(2)
      .for('share');
  if (holds.length === 0) return ExistingCancellationState.NONE;
  if (holds.length !== 1 || !holds[0]) existingBillingRefusal();
  const intent = await readIntent(tx, holds[0].id);
  if (intent) requestFrom(intent, holds[0]);
  return intent
    ? z
        .enum(['requested', 'pending', 'confirmed', 'review'])
        .parse(intent.state)
    : ExistingCancellationState.NONE;
}
/** Owner-only handover tooling supplies a trusted verifier. No customer field or cancellation result can release a biller. */
export async function applyExistingBillerHandover(
  tx: DrizzleDBOrTx,
  input: ExistingBillerHandover,
  expectedDigest: string,
  verify: (
    tx: DrizzleDBOrTx,
    proof: Readonly<ExistingBillerHandover>
  ) => Promise<boolean>
) {
  const proof = existingBillerHandover.parse(input),
    digest = existingBillingDigest(proof);
  if (
    digest !==
    z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(expectedDigest)
  )
    existingBillingRefusal();
  const scope = await lockScope(tx, {
      userId: proof.request.userId,
      organizationId: proof.request.organizationId,
    }),
    hold = await held(tx, scope, proof.request.continuityId),
    intent = await readIntent(tx, hold.id);
  if (
    !intent ||
    existingBillingDigest(requestFrom(intent, hold)) !==
      existingBillingDigest(proof.request) ||
    intent.state !== ExistingCancellationState.CONFIRMED ||
    intent.responseSha256 !== proof.cancellationEvidenceSha256
  )
    existingBillingRefusal();
  if (hold.state === BillingContinuityState.RELEASED) {
    if (hold.releaseEvidenceSha256 !== digest) existingBillingRefusal();
    return { replay: true, digest };
  }
  const [time] = await tx.execute<{ now: string }>(
      sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') now LIMIT 1`
    ),
    now = Date.parse(time?.now ?? '');
  if (
    !Number.isFinite(now) ||
    Date.parse(proof.observedAt) > now ||
    now - Date.parse(proof.observedAt) > 300000 ||
    Date.parse(proof.expiresAt) <= now ||
    Date.parse(proof.expiresAt) - Date.parse(proof.observedAt) > 300000
  )
    existingBillingRefusal();
  if ((await verify(tx, Object.freeze(proof))) !== true)
    existingBillingRefusal();
  await tx
    .update(saasBillingContinuity)
    .set({
      state: BillingContinuityState.RELEASED,
      releasedAt: sql`clock_timestamp() AT TIME ZONE 'UTC'`,
      releaseEvidenceSha256: digest,
    })
    .where(
      and(
        eq(saasBillingContinuity.id, hold.id),
        eq(saasBillingContinuity.state, BillingContinuityState.HELD)
      )
    );
  return { replay: false, digest };
}
