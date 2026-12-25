import {
  saasTokenBalances as balances,
  saasTokenTransactions as ledger,
} from '../schema/subscriptions';
import { assertTokenOperationAllowed } from './account-policy';
import {
  addTokens,
  broadcastTokenBalance,
  deductTokens,
} from './token-service';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { authorizeBillingReview } from '@/core-payments/lib/review-inbox';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import { lockUserWriteFence } from '@/core/lib/analytics/user-write-fence';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';

export const staffDebit = z.strictObject({
  requestId: z.uuidv4().transform((value) => value.toLowerCase()),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  browserId: z.string().min(1).max(128),
  organizationId: z.string().uuid(),
  amount: z.number().int().min(1).max(1_000_000),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}]+$/u),
});
export const staffCredit = staffDebit.extend({
  bucket: z.enum(['plan', 'purchased']).default('purchased'),
});
type Input = z.output<typeof staffCredit> | z.output<typeof staffDebit>;
type Context = Parameters<typeof authorizeBillingReview>[1];

function conflict(): never {
  throw new TRPCError({
    code: 'CONFLICT',
    message: 'Wallet request does not match the recorded adjustment.',
  });
}

type Tx = Parameters<typeof authorizeBillingReview>[0];
export const staffWalletInput = z.strictObject({
  organizationId: z.uuid(),
  requestId: z.uuidv4().optional(),
});
async function lockWallet(tx: Tx, organizationId: string, browserId: string) {
  const [owner, duplicate] = await tx
    .select({ id: member.userId })
    .from(member)
    .where(
      and(eq(member.organizationId, organizationId), eq(member.role, 'owner'))
    )
    .limit(2);
  if (!owner || duplicate)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Wallet ownership needs review.',
    });
  await lockUserWriteFence(tx, owner.id);
  // Prevent new memberships acquiring an FK lock between the ownership check and commit.
  const [target] = await tx
    .select({ id: organization.id, name: organization.name })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1)
    .for('update');
  if (!target)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Wallet ownership needs review.',
    });
  // Lock every membership, including a non-owner about to be promoted.
  await tx.execute(
    sql`SELECT 1 FROM ${member} WHERE ${member.organizationId}=${organizationId} ORDER BY ${member.id} FOR SHARE`
  );
  const owners = await tx
    .select({
      id: user.id,
      membership: member.id,
      banned: user.banned,
      guest: user.isAnonymous,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(eq(member.organizationId, organizationId), eq(member.role, 'owner'))
    )
    .limit(2)
    .for('share');
  if (
    owners.length !== 1 ||
    owners[0]?.id !== owner.id ||
    owners[0].banned !== false ||
    owners[0].guest !== false
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Wallet ownership needs review.',
    });
  const ownership = (requestId: string) =>
    createHash('sha256')
      .update(
        JSON.stringify([
          requestId,
          organizationId,
          owner.id,
          owners[0].membership,
        ])
      )
      .digest('hex');
  await getSubscriptionsDeps().authorizeWalletHistory?.(tx, {
    organizationId,
    userId: owner.id,
  });

  const [row] = await tx
    .select({
      id: balances.id,
      purchased: balances.balance,
      plan: balances.planBalance,
      version: balances.planVersion,
      added: balances.lifetimeAdded,
      used: balances.lifetimeUsed,
      updated: sql<string>`to_char(${balances.updatedAt},'YYYY-MM-DD HH24:MI:SS.US')`,
    })
    .from(balances)
    .where(eq(balances.organizationId, organizationId))
    .limit(1)
    .for('update');
  const receiptScope = createHash('sha256')
    .update(
      JSON.stringify([
        browserId,
        organizationId,
        owner.id,
        owners[0].membership,
      ])
    )
    .digest('hex');
  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        browserId,
        organizationId,
        target.name,
        owner.id,
        owners[0].membership,
        row ?? null,
      ])
    )
    .digest('hex');
  return {
    ownership,
    review: {
      browserId,
      organizationId,
      name: target.name,
      receiptScope,
      revision,
      purchased: row?.purchased ?? 0,
      plan: row?.plan ?? 0,
    },
  };
}
export async function reviewStaffWallet(
  ctx: Context,
  { organizationId, requestId }: z.output<typeof staffWalletInput>
) {
  return ctx.db.transaction(async (tx) => {
    const browserId = await authorizeBillingReview(tx, ctx);
    const { review, ownership } = await lockWallet(
      tx,
      organizationId,
      browserId
    );
    const adjustments = await tx
      .select({
        id: ledger.id,
        amount: ledger.amount,
        createdAt: ledger.createdAt,
      })
      .from(ledger)
      .where(
        and(
          eq(ledger.organizationId, organizationId),
          eq(ledger.reason, 'staff_adjustment')
        )
      )
      .orderBy(desc(ledger.createdAt), desc(ledger.id))
      .limit(5);
    // Do not infer completion from one ledger entry or expose another staff member's audit.
    const [match] = requestId
      ? await tx
          .select({ id: ledger.id })
          .from(ledger)
          .innerJoin(cmsAuditLog, eq(cmsAuditLog.id, requestId))
          .where(
            and(
              eq(ledger.id, requestId),
              eq(ledger.organizationId, organizationId),
              eq(ledger.reason, 'staff_adjustment'),
              eq(cmsAuditLog.entityType, 'organization'),
              eq(cmsAuditLog.entityId, organizationId),
              eq(cmsAuditLog.userId, ctx.session.user.id),
              eq(cmsAuditLog.action, 'billing.wallet.adjust'),
              sql`${cmsAuditLog.metadata}->>'ownership'=${ownership(requestId)}`,
              sql`${cmsAuditLog.metadata}->>'amount'=${ledger.amount}::text`
            )
          )
          .limit(1)
      : [];
    await authorizeBillingReview(tx, ctx, browserId);
    return { ...review, adjustments, recordedRequest: match?.id ?? null };
  });
}

/** The staff note belongs only in the audit. Never let a manual reason impersonate a verified payment or imported ledger entry. */
export async function adjustWallet(ctx: Context, input: Input) {
  const { organizationId, amount, browserId, requestId, reason } = input;
  const actor = ctx.session.user.id;
  const bucket = 'bucket' in input ? input.bucket : null;
  const operation = bucket ? 'credit' : 'debit';
  const delta = bucket ? amount : -amount;
  const details = z.strictObject({
    amount: z.literal(delta),
    bucket: bucket ? z.literal(bucket) : z.null(),
    reason: z.literal(reason),
    expectedRevision: z.literal(input.expectedRevision),
  });
  const result = await ctx.db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'staff-wallet:' + requestId},0))`
    );
    await authorizeBillingReview(tx, ctx, browserId);
    const wallet = await lockWallet(tx, organizationId, browserId);
    const ownership = wallet.ownership(requestId);
    const [existing] = await tx
      .select({
        organizationId: ledger.organizationId,
        amount: ledger.amount,
        reason: ledger.reason,
        balance: ledger.balanceAfter,
      })
      .from(ledger)
      .where(eq(ledger.id, requestId))
      .limit(1)
      .for('share');
    const [audit] = await tx
      .select({
        actor: cmsAuditLog.userId,
        entity: cmsAuditLog.entityId,
        action: cmsAuditLog.action,
        type: cmsAuditLog.entityType,
        details: cmsAuditLog.metadata,
      })
      .from(cmsAuditLog)
      .where(eq(cmsAuditLog.id, requestId))
      .limit(1)
      .for('share');
    if (existing || audit) {
      await assertTokenOperationAllowed(organizationId, operation, tx);

      if (
        !existing ||
        existing.organizationId !== organizationId ||
        existing.amount !== delta ||
        existing.reason !== 'staff_adjustment' ||
        !audit ||
        audit.actor !== actor ||
        audit.action !== 'billing.wallet.adjust' ||
        audit.entity !== organizationId ||
        audit.type !== 'organization' ||
        !details
          .extend({ ownership: z.literal(ownership) })
          .safeParse(audit.details).success
      )
        conflict();
      await authorizeBillingReview(tx, ctx, browserId);
      return { balance: existing.balance, replayed: true };
    }
    if (wallet.review.revision !== input.expectedRevision) conflict();
    const opts = { tx, transactionId: requestId };
    const balance = bucket
      ? await addTokens(organizationId, amount, 'staff_adjustment', undefined, {
          ...opts,
          bucket,
        })
      : await deductTokens(
          organizationId,
          amount,
          'staff_adjustment',
          undefined,
          opts
        );
    await authorizeBillingReview(tx, ctx, browserId);
    await tx.insert(cmsAuditLog).values({
      id: requestId,
      userId: actor,
      action: 'billing.wallet.adjust',
      entityType: 'organization',
      entityId: organizationId,
      metadata: {
        amount: delta,
        bucket,
        reason,
        expectedRevision: input.expectedRevision,
        ownership,
      },
    });
    return { balance, replayed: false };
  });
  if (!result.replayed) broadcastTokenBalance(organizationId, result.balance);
  return result;
}
