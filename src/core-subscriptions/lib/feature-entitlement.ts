import { getFinitePlanAccess } from './finite-access';
import type { FinitePlanAccess } from './finite-access-contract';
import { getEntitlementSubscription } from './subscription-access';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { saasFinitePlanAccess } from '@/core-subscriptions/schema/finite-access';
import { FiniteAccessState } from '@/core-subscriptions/types/finite-access';
import { type DrizzleDBOrTx, db } from '@/server/db';
import { member } from '@/server/db/schema/organization';

export type FeatureEntitlement =
  | Readonly<{
      kind: 'native';
      planId: string;
      subscription: NonNullable<
        Awaited<ReturnType<typeof getEntitlementSubscription>>
      >;
    }>
  | Readonly<{ kind: 'finite'; planId: string; access: FinitePlanAccess }>;
export interface FeatureEntitlementOptions {
  tx?: DrizzleDBOrTx;
  now?: Date;
  userId?: string;
}
function refuse(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Existing feature access requires current personal ownership and account evidence',
  });
}
async function read(
  tx: DrizzleDBOrTx,
  orgId: string,
  options: FeatureEntitlementOptions
): Promise<FeatureEntitlement | null> {
  if ('$client' in tx) refuse();
  z.string().uuid().parse(orgId);
  if (options.userId !== undefined) z.string().uuid().parse(options.userId);
  if (options.userId !== undefined) {
    const memberships = await tx
      .select({ userId: member.userId })
      .from(member)
      .where(
        and(eq(member.organizationId, orgId), eq(member.userId, options.userId))
      )
      .limit(2);
    if (memberships.length !== 1)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Feature access requires account membership',
      });
  }
  const native = await getEntitlementSubscription(
    orgId,
    options.now ?? new Date(),
    { tx, lock: true }
  );
  if (native)
    return Object.freeze({
      kind: 'native',
      planId: native.planId,
      subscription: native,
    });
  const candidates = await tx
    .select({ userId: saasFinitePlanAccess.userId })
    .from(saasFinitePlanAccess)
    .where(
      and(
        eq(saasFinitePlanAccess.organizationId, orgId),
        eq(saasFinitePlanAccess.state, FiniteAccessState.ENABLED)
      )
    )
    .limit(2);
  if (candidates.length > 1) refuse();
  const candidate = candidates[0];
  let finite: FinitePlanAccess | null = null;
  if (candidate) {
    if (
      !candidate.userId ||
      (options.userId !== undefined && options.userId !== candidate.userId)
    )
      refuse();
    // The first native lookup locked no rows. Preserve the finite fence/user/account lock order before rechecking takeover.
    finite = await getFinitePlanAccess(tx, {
      organizationId: orgId,
      userId: candidate.userId,
    });
    const members = await tx
      .select({ userId: member.userId, role: member.role })
      .from(member)
      .where(eq(member.organizationId, orgId))
      .limit(2)
      .for('share');
    if (
      finite &&
      (members.length !== 1 ||
        members[0]?.userId !== candidate.userId ||
        members[0]?.role !== 'owner')
    )
      refuse();
  }
  if (candidate) {
    const takeover = await getEntitlementSubscription(
      orgId,
      options.now ?? new Date(),
      { tx, lock: true }
    );
    if (takeover)
      return Object.freeze({
        kind: 'native',
        planId: takeover.planId,
        subscription: takeover,
      });
  }
  return finite
    ? Object.freeze({ kind: 'finite', planId: finite.planId, access: finite })
    : null;
}
/** Feature access only. Native paid-period, reward, financial and billing APIs must keep their independent receipt checks. */
export function getFeatureEntitlement(
  orgId: string,
  options: FeatureEntitlementOptions = {}
): Promise<FeatureEntitlement | null> {
  return options.tx
    ? read(options.tx, orgId, options)
    : db.transaction((tx) => read(tx, orgId, options));
}
