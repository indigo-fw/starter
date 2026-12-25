import { getSubscriptionsDeps } from '../deps';
import { saasTokenTransactions as ledger } from '../schema/subscriptions';
import {
  type BillingAccountContext,
  readBillingAccount,
} from './customer-billing-state';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import type { DrizzleDBOrTx } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';

export const walletPage = z
  .object({
    limit: z.number().int().min(1).max(100).default(20),
    before: z.string().uuid().optional(),
    account: z.string().uuid().optional(),
  })
  .strict();

function category(reason: string, amount: number) {
  switch (reason) {
    case 'purchase':
    case 'subscription_grant':
    case 'expiry':
    case 'refund':
    case 'bonus':
      return reason;
    default:
      return amount < 0
        ? ('spent' as const)
        : amount > 0
          ? ('added' as const)
          : ('adjustment' as const);
  }
}
function denied(): never {
  throw new TRPCError({ code: 'FORBIDDEN' });
}

export type HistoryContext = BillingAccountContext & {
  session: { user: { id: string }; session?: { id: string } | null };
  headers?: Headers;
};
export async function readFinancialHistory<T>(
  ctx: HistoryContext,
  expected: string | undefined,
  read: (tx: DrizzleDBOrTx, orgId: string, uid: string) => Promise<T>
) {
  const account = await readBillingAccount(ctx);
  const sid = ctx.session.session?.id;
  if (
    !sid ||
    !ctx.headers ||
    !account.canManage ||
    isImpersonation(ctx.session.session) ||
    ctx.headers?.has('authorization') ||
    ctx.headers?.has('x-api-key')
  )
    denied();
  const { orgId } = account;
  const uid = ctx.session.user.id;
  if (expected && expected !== orgId) denied();
  return ctx.db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
    const [active, duplicate] = await tx
      .select({ role: member.role, createdAt: session.createdAt })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .innerJoin(session, eq(session.userId, user.id))
      .where(
        and(
          eq(member.organizationId, orgId),
          eq(member.userId, uid),
          eq(user.banned, false),
          eq(session.id, sid),
          or(
            isNull(session.activeOrganizationId),
            eq(session.activeOrganizationId, orgId)
          ),
          sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`,
          userWritableCondition(uid)
        )
      )
      .limit(2)
      .for('share');
    if (
      !active ||
      duplicate ||
      isSessionInvalidated(uid, active.createdAt) ||
      !['owner', 'admin'].includes(active.role)
    )
      denied();
    await getSubscriptionsDeps().authorizeWalletHistory?.(tx, {
      organizationId: orgId,
      userId: uid,
    });

    return read(tx, orgId, uid);
  });
}

/** Customer ledger. Never return freeform staff reasons, source references or operation metadata. */
export async function walletEntries(
  ctx: HistoryContext,
  input: z.infer<typeof walletPage>
) {
  const { limit, before, account } = walletPage.parse(input);
  return readFinancialHistory(ctx, account, async (tx, orgId) => {
    // Use the original PostgreSQL microseconds for ties and cursor boundaries.
    const stamp = sql<string>`to_char(${ledger.createdAt},'YYYY-MM-DD HH24:MI:SS.US')`;
    const [anchor] = before
      ? await tx
          .select({ stamp })
          .from(ledger)
          .where(and(eq(ledger.organizationId, orgId), eq(ledger.id, before)))
          .limit(1)
      : [];
    if (before && !anchor) denied();
    const rows = await tx
      .select({
        id: ledger.id,
        createdAt: ledger.createdAt,
        amount: ledger.amount,
        reason: ledger.reason,
        balanceAfter: ledger.balanceAfter,
      })
      .from(ledger)
      .where(
        and(
          eq(ledger.organizationId, orgId),
          anchor
            ? sql`(${ledger.createdAt},${ledger.id}) < (${anchor.stamp}::timestamp,${before}::text)`
            : undefined
        )
      )
      .orderBy(desc(ledger.createdAt), desc(ledger.id))
      .limit(limit);
    return rows.map(({ reason, ...entry }) => ({
      ...entry,
      reason: category(reason, entry.amount),
    }));
  });
}
