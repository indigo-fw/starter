import { requireCheckoutBrowser } from './checkout-resume';
import {
  type BillingAccountContext,
  readBillingAccount,
} from './customer-billing-state';
import { TRPCError } from '@trpc/server';
import { and, eq, isNull, or, sql } from 'drizzle-orm';

import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import type { DrizzleDBOrTx } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';

// A signed cookie can outlive the selected organization or the database session.
// Members can read summaries. Detailed history and changes keep their stricter checks.
export async function verifyBillingSummary(
  ctx: BillingAccountContext & { headers: Headers },
  account: { orgId: string; canManage: boolean },
  tx?: DrizzleDBOrTx
) {
  const sid = requireCheckoutBrowser(ctx),
    uid = ctx.session.user.id;
  const query = (tx ?? ctx.db)
    .select({ role: member.role, issued: session.createdAt })
    .from(session)
    .innerJoin(user, eq(session.userId, user.id))
    .innerJoin(member, eq(member.userId, user.id))
    .where(
      and(
        eq(session.id, sid),
        eq(user.id, uid),
        eq(user.banned, false),
        eq(member.organizationId, account.orgId),
        or(
          eq(session.activeOrganizationId, account.orgId),
          ctx.activeOrganizationId === null
            ? isNull(session.activeOrganizationId)
            : undefined
        ),
        sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`,
        userWritableCondition(uid)
      )
    )
    .limit(2);
  const [active, duplicate] = await (tx ? query.for('share') : query);
  if (
    !active ||
    duplicate ||
    isSessionInvalidated(uid, active.issued) ||
    ['owner', 'admin'].includes(active.role) !== account.canManage
  )
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Billing account changed. Refresh and try again.',
    });
}

// Personal codes belong to the user. Even the active-code lookup can retire an
// expired usage, so serialize it with erasure and verify the browser in that write.
export async function withPersonalDiscount<T>(
  ctx: BillingAccountContext & { headers: Headers },
  run: (tx: DrizzleDBOrTx) => Promise<T>
) {
  requireCheckoutBrowser(ctx);
  const account = await readBillingAccount(ctx);
  return withUserWrite(ctx.db, ctx.session.user.id, async (tx) => {
    await verifyBillingSummary(ctx, account, tx);
    const result = await run(tx);
    await verifyBillingSummary(ctx, account, tx);
    return result;
  });
}
