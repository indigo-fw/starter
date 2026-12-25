import { TRPCError } from '@trpc/server';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  type FiniteAccessProposal,
  type FinitePlanAccess,
  finiteAccessDigest,
  finiteAccessIsCurrent,
  finiteAccessProposal,
  finiteAccessRefusal,
  finiteAccessScope,
} from '@/core-subscriptions/lib/finite-access-contract';
import {
  saasBillingContinuity,
  saasFinitePlanAccess,
} from '@/core-subscriptions/schema/finite-access';
import {
  saasSubscriptionCheckouts,
  saasSubscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind,
  SubscriptionCheckoutStatus,
} from '@/core-subscriptions/types/checkout';
import {
  BillingContinuityState,
  FiniteAccessState,
} from '@/core-subscriptions/types/finite-access';
import { readUserLifecycle } from '@/core/lib/auth/user-lifecycle';
import type { DrizzleDBOrTx } from '@/server/db';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

type Scope = z.infer<typeof finiteAccessScope>;
const uuid = z.string().uuid();
function borrowed(tx: DrizzleDBOrTx) {
  if ('$client' in tx) finiteAccessRefusal();
}
async function instant(tx: DrizzleDBOrTx) {
  const [row] = await tx.execute<{ now: string }>(
    sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') now LIMIT 1`
  );
  if (!row) finiteAccessRefusal();
  return row.now;
}
async function lockAccount(
  tx: DrizzleDBOrTx,
  organizationId: string,
  write: boolean
) {
  borrowed(tx);
  uuid.parse(organizationId);
  const query = tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  const [account] = await query.for(write ? 'no key update' : 'share');
  if (!account) finiteAccessRefusal();
}
async function lockScope(tx: DrizzleDBOrTx, input: Scope, write: boolean) {
  borrowed(tx);
  const scope = finiteAccessScope.parse(input);
  if (write)
    await tx
      .insert(userWriteFences)
      .values({ userId: scope.userId })
      .onConflictDoNothing();
  const [fence] = await tx
    .select({ blockedAt: userWriteFences.blockedAt })
    .from(userWriteFences)
    .where(eq(userWriteFences.userId, scope.userId))
    .limit(1)
    .for('share');
  if (!fence || fence.blockedAt !== null) finiteAccessRefusal();
  const lifecycle = await readUserLifecycle(tx, scope.userId);
  if (lifecycle.anonymous || lifecycle.registeredAt === null)
    finiteAccessRefusal();
  await lockAccount(tx, scope.organizationId, write);
  const members = await tx
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, scope.organizationId),
        eq(member.userId, scope.userId)
      )
    )
    .limit(2)
    .for('share');
  if (members.length !== 1) finiteAccessRefusal();
  return scope;
}
async function accessRows(tx: DrizzleDBOrTx, scope: Scope, id?: string) {
  return tx
    .select({
      id: saasFinitePlanAccess.id,
      organizationId: saasFinitePlanAccess.organizationId,
      userId: saasFinitePlanAccess.userId,
      sourceKey: saasFinitePlanAccess.sourceKey,
      planId: saasFinitePlanAccess.planId,
      state: saasFinitePlanAccess.state,
      validFrom: sql<string>`to_char(${saasFinitePlanAccess.validFrom},'YYYY-MM-DD HH24:MI:SS.US')`,
      validUntil: sql<string>`to_char(${saasFinitePlanAccess.validUntil},'YYYY-MM-DD HH24:MI:SS.US')`,
      reviewAfter: sql<
        string | null
      >`to_char(${saasFinitePlanAccess.reviewAfter},'YYYY-MM-DD HH24:MI:SS.US')`,
      observedAt: sql<string>`to_char(${saasFinitePlanAccess.observedAt},'YYYY-MM-DD HH24:MI:SS.US')`,
      evidenceSha256: saasFinitePlanAccess.evidenceSha256,
      endEvidenceSha256: saasFinitePlanAccess.endEvidenceSha256,
      nativeSuccessorAt: sql<
        string | null
      >`to_char(${saasFinitePlanAccess.nativeSuccessorAt},'YYYY-MM-DD HH24:MI:SS.US')`,
    })
    .from(saasFinitePlanAccess)
    .where(
      and(
        eq(saasFinitePlanAccess.organizationId, scope.organizationId),
        eq(saasFinitePlanAccess.userId, scope.userId),
        id
          ? eq(saasFinitePlanAccess.id, id)
          : eq(saasFinitePlanAccess.state, FiniteAccessState.ENABLED)
      )
    )
    .limit(2)
    .for('share');
}
async function nativeHistory(tx: DrizzleDBOrTx, organizationId: string) {
  // The account lock serializes activation; a row lock here would invert its trigger's lock order.
  const [row] = await tx
    .select({ id: saasSubscriptions.id })
    .from(saasSubscriptions)
    .where(eq(saasSubscriptions.organizationId, organizationId))
    .limit(1);
  if (row) return true;
  const [pending] = await tx
    .select({ id: saasSubscriptionCheckouts.id })
    .from(saasSubscriptionCheckouts)
    .where(
      and(
        eq(saasSubscriptionCheckouts.organizationId, organizationId),
        eq(saasSubscriptionCheckouts.kind, BillingCheckoutKind.SUBSCRIPTION),
        inArray(saasSubscriptionCheckouts.status, [
          SubscriptionCheckoutStatus.CREATING,
          SubscriptionCheckoutStatus.PENDING,
          SubscriptionCheckoutStatus.REVIEW,
        ])
      )
    )
    .limit(1);
  return pending !== undefined;
}
function conflict(): never {
  throw new TRPCError({
    code: 'CONFLICT',
    message:
      'Finite access evidence or state changed; no replay repair is allowed',
  });
}

/** Trusted migration only. The project must recheck source, immutable ownership, checkpoints and prior holds in this exact transaction. */
export async function stageFinitePlanAccess(
  tx: DrizzleDBOrTx,
  value: FiniteAccessProposal,
  verify: (
    tx: DrizzleDBOrTx,
    proposal: Readonly<FiniteAccessProposal>
  ) => Promise<void>
) {
  borrowed(tx);
  const proposal = finiteAccessProposal.parse(value);
  if (typeof verify !== 'function') finiteAccessRefusal();
  const scope = await lockScope(
    tx,
    { organizationId: proposal.organizationId, userId: proposal.userId },
    true
  );
  await verify(tx, Object.freeze({ ...proposal }));
  const rows = await accessRows(tx, scope, proposal.id);
  const prior = rows[0];
  if (rows.length > 1) conflict();
  if (prior) {
    for (const key of Object.keys(proposal) as Array<
      keyof FiniteAccessProposal
    >)
      if (prior[key] !== proposal[key]) conflict();
    const [hold] = await tx
      .select()
      .from(saasBillingContinuity)
      .where(
        and(
          eq(saasBillingContinuity.organizationId, scope.organizationId),
          eq(saasBillingContinuity.sourceKey, proposal.sourceKey)
        )
      )
      .limit(1)
      .for('share');
    if (
      !hold ||
      hold.id !== proposal.id ||
      hold.userId !== scope.userId ||
      hold.evidenceSha256 !== proposal.evidenceSha256
    )
      conflict();
    return { id: prior.id, state: prior.state, replay: true };
  }
  const now = await instant(tx);
  if (
    proposal.observedAt > now ||
    proposal.validUntil <= now ||
    (proposal.reviewAfter !== null && proposal.reviewAfter <= now) ||
    (await nativeHistory(tx, scope.organizationId))
  )
    finiteAccessRefusal();
  const [inserted] = await tx
    .insert(saasFinitePlanAccess)
    .values({ ...proposal, state: FiniteAccessState.STAGED })
    .onConflictDoNothing()
    .returning({ id: saasFinitePlanAccess.id });
  if (!inserted) conflict();
  const [hold] = await tx
    .insert(saasBillingContinuity)
    .values({
      id: proposal.id,
      organizationId: scope.organizationId,
      userId: scope.userId,
      sourceKey: proposal.sourceKey,
      evidenceSha256: proposal.evidenceSha256,
      state: BillingContinuityState.HELD,
    })
    .onConflictDoNothing()
    .returning({ id: saasBillingContinuity.id });
  if (!hold) conflict();
  return { id: inserted.id, state: FiniteAccessState.STAGED, replay: false };
}

/** An explicit separately reviewed operation, never a staging, startup or read side effect. */
export async function enableFinitePlanAccess(
  tx: DrizzleDBOrTx,
  scopeInput: Scope,
  idInput: string,
  expectedDigest: string,
  verify: (tx: DrizzleDBOrTx) => Promise<void>
) {
  const scope = await lockScope(tx, scopeInput, true),
    id = uuid.parse(idInput),
    digest = finiteAccessDigest.parse(expectedDigest);
  if (typeof verify !== 'function') finiteAccessRefusal();
  await verify(tx);
  const rows = await accessRows(tx, scope, id),
    row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.evidenceSha256 !== digest ||
    (row.state !== FiniteAccessState.STAGED &&
      row.state !== FiniteAccessState.ENABLED)
  )
    finiteAccessRefusal();
  if (await nativeHistory(tx, scope.organizationId)) finiteAccessRefusal();
  const now = await instant(tx);
  if (
    !finiteAccessIsCurrent(
      {
        state: FiniteAccessState.ENABLED,
        validFrom: row.validFrom,
        validUntil: row.validUntil,
        reviewAfter: row.reviewAfter,
        observedAt: row.observedAt,
      },
      now
    )
  )
    finiteAccessRefusal();
  const [hold] = await tx
    .select({
      state: saasBillingContinuity.state,
      evidenceSha256: saasBillingContinuity.evidenceSha256,
    })
    .from(saasBillingContinuity)
    .where(
      and(
        eq(saasBillingContinuity.id, id),
        eq(saasBillingContinuity.organizationId, scope.organizationId),
        eq(saasBillingContinuity.userId, scope.userId)
      )
    )
    .limit(1)
    .for('share');
  if (
    !hold ||
    hold.state !== BillingContinuityState.HELD ||
    hold.evidenceSha256 !== digest
  )
    finiteAccessRefusal();
  if (row.state === FiniteAccessState.ENABLED) return { id, replay: true };
  await tx
    .update(saasFinitePlanAccess)
    .set({ state: FiniteAccessState.ENABLED, enabledAt: now })
    .where(
      and(
        eq(saasFinitePlanAccess.id, id),
        eq(saasFinitePlanAccess.organizationId, scope.organizationId)
      )
    );
  return { id, replay: false };
}

/** Account serialization keeps the current grant decision stable against native takeover. */
export async function getFinitePlanAccess(
  tx: DrizzleDBOrTx,
  scopeInput: Scope
): Promise<FinitePlanAccess | null> {
  const scope = await lockScope(tx, scopeInput, false);
  const rows = await accessRows(tx, scope),
    row = rows[0];
  if (rows.length > 1) finiteAccessRefusal();
  if (!row) return null;
  const now = await instant(tx);
  if (row.nativeSuccessorAt !== null && row.nativeSuccessorAt <= now)
    return null;
  const validUntil =
    row.nativeSuccessorAt !== null && row.nativeSuccessorAt < row.validUntil
      ? row.nativeSuccessorAt
      : row.validUntil;
  const reviewAfter =
    row.reviewAfter !== null && row.reviewAfter < validUntil
      ? row.reviewAfter
      : null;
  if (
    !finiteAccessIsCurrent(
      {
        state: row.state,
        validFrom: row.validFrom,
        validUntil,
        reviewAfter,
        observedAt: row.observedAt,
      },
      now
    )
  )
    return null;
  return Object.freeze({
    kind: 'finite',
    id: row.id,
    planId: row.planId,
    validFrom: row.validFrom,
    validUntil,
    reviewAfter,
    evidenceSha256: row.evidenceSha256,
    paidPeriodVerified: false,
    authorizesPayments: false,
  });
}

/** A durable collection hold has no expiry and is independent of the access state or owner erasure. */
export async function hasBillingContinuityHold(
  tx: DrizzleDBOrTx,
  organizationId: string
) {
  await lockAccount(tx, organizationId, false);
  const [row] = await tx
    .select({ id: saasBillingContinuity.id })
    .from(saasBillingContinuity)
    .where(
      and(
        eq(saasBillingContinuity.organizationId, organizationId),
        eq(saasBillingContinuity.state, BillingContinuityState.HELD)
      )
    )
    .limit(1)
    .for('share');
  return row !== undefined;
}

/** Trusted revocation/supersession preserves the independent billing ownership hold. */
export async function endFinitePlanAccess(
  tx: DrizzleDBOrTx,
  scopeInput: Scope,
  idInput: string,
  expectedDigest: string,
  endEvidence: string,
  state: 'revoked' | 'superseded'
) {
  const scope = await lockScope(tx, scopeInput, true),
    id = uuid.parse(idInput),
    digest = finiteAccessDigest.parse(expectedDigest),
    evidence = finiteAccessDigest.parse(endEvidence);
  z.enum([FiniteAccessState.REVOKED, FiniteAccessState.SUPERSEDED]).parse(
    state
  );
  const rows = await accessRows(tx, scope, id),
    row = rows[0];
  if (rows.length !== 1 || !row || row.evidenceSha256 !== digest)
    finiteAccessRefusal();
  if (
    row.state === FiniteAccessState.REVOKED ||
    row.state === FiniteAccessState.SUPERSEDED
  ) {
    if (row.state !== state || row.endEvidenceSha256 !== evidence) conflict();
    return { id, replay: true };
  }
  await tx
    .update(saasFinitePlanAccess)
    .set({ state, endedAt: await instant(tx), endEvidenceSha256: evidence })
    .where(
      and(
        eq(saasFinitePlanAccess.id, id),
        eq(saasFinitePlanAccess.organizationId, scope.organizationId)
      )
    );
  return { id, replay: false };
}
