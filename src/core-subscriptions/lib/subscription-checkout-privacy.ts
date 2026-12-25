import { subscriptionCheckoutPaymentLinks as links } from './checkout-payment-link-record';
import { registerFiniteAccessPrivacy } from './finite-access-privacy';
import {
  eraseMembershipDecisions,
  exportMembershipDecisions,
} from './membership-decisions';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  saasDiscountUsages,
  saasSubscriptionCheckouts,
  saasSubscriptions,
  saasTokenPackReceipts,
} from '@/core-subscriptions/schema/subscriptions';
import { SubscriptionStatus } from '@/core-subscriptions/types/billing';
import { erasedCheckoutOwner } from '@/core-subscriptions/types/checkout';
import { withUserErasureWrite } from '@/core/lib/analytics/user-write-fence';
import { registerHook } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

export async function exportSubscriptionCheckouts(value: string) {
  const userId = z.string().uuid().parse(value);
  return db.transaction(
    async (tx) => {
      const records = [];
      let after: string | undefined;
      for (;;) {
        const rows = await tx
          .select({
            id: saasSubscriptionCheckouts.id,
            organizationId: saasSubscriptionCheckouts.organizationId,
            providerId: saasSubscriptionCheckouts.providerId,
            planId: saasSubscriptionCheckouts.planId,
            interval: saasSubscriptionCheckouts.interval,
            kind: saasSubscriptionCheckouts.kind,
            packId: saasSubscriptionCheckouts.packId,
            status: saasSubscriptionCheckouts.status,
            paymentStatus: saasSubscriptionCheckouts.paymentStatus,
            expectedAllowance: saasSubscriptionCheckouts.expectedAllowance,
            allowanceCredited: saasSubscriptionCheckouts.allowanceCredited,
            nativePaymentId: links.paymentGrantId,
            createdAt: saasSubscriptionCheckouts.createdAt,
            processedAt: saasSubscriptionCheckouts.processedAt,
            lastInspectionAt: saasSubscriptionCheckouts.lastInspectionAt,
            lastInspectionState: saasSubscriptionCheckouts.lastInspectionState,
          })
          .from(saasSubscriptionCheckouts)
          .leftJoin(links, eq(links.checkoutId, saasSubscriptionCheckouts.id))
          .where(
            and(
              eq(saasSubscriptionCheckouts.userId, userId),
              after ? gt(saasSubscriptionCheckouts.id, after) : undefined
            )
          )
          .orderBy(asc(saasSubscriptionCheckouts.id))
          .limit(250);
        records.push(...rows);
        if (records.length > 10000)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Checkout portability requires an offline export; no records were silently truncated',
          });
        if (rows.length < 250) return records;
        after = rows.at(-1)?.id;
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export async function exportTokenPackPayments(value: string) {
  const userId = z.string().uuid().parse(value);
  return db.transaction(
    async (tx) => {
      const records = [];
      let after: string | undefined;
      for (;;) {
        const rows = await tx
          .select({
            id: saasTokenPackReceipts.id,
            organizationId: saasTokenPackReceipts.organizationId,
            providerId: saasTokenPackReceipts.providerId,
            paymentReference: saasTokenPackReceipts.paymentReference,
            packId: saasTokenPackReceipts.packId,
            tokens: saasTokenPackReceipts.tokens,
            amountCents: saasTokenPackReceipts.amountCents,
            currency: saasTokenPackReceipts.currency,
            paidAt: saasTokenPackReceipts.paidAt,
            refundedAt: saasTokenPackReceipts.refundedAt,
            refundedTokens: saasTokenPackReceipts.refundedTokens,
          })
          .from(saasTokenPackReceipts)
          .where(
            and(
              eq(saasTokenPackReceipts.userId, userId),
              after ? gt(saasTokenPackReceipts.id, after) : undefined
            )
          )
          .orderBy(asc(saasTokenPackReceipts.id))
          .limit(250);
        records.push(...rows);
        if (records.length > 10000)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Payment portability requires an offline export; no records were silently truncated',
          });
        if (rows.length < 250) return records;
        after = rows.at(-1)?.id;
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export async function eraseSubscriptionCheckoutIdentity(value: string) {
  const userId = z.string().uuid().parse(value);
  await withUserErasureWrite(db, userId, async (tx) => {
    await eraseMembershipDecisions(tx, userId);
    // Keep historical counters and unresolved capacity while removing the account identifier.
    await tx
      .update(saasDiscountUsages)
      .set({ userId: erasedCheckoutOwner })
      .where(eq(saasDiscountUsages.userId, userId));
    await tx
      .update(saasTokenPackReceipts)
      .set({ userId: null })
      .where(eq(saasTokenPackReceipts.userId, userId));
    await tx
      .update(saasSubscriptionCheckouts)
      .set({
        userId: erasedCheckoutOwner,
        checkoutUrl: null,
        status: sql`CASE WHEN ${saasSubscriptionCheckouts.status} IN ('creating','pending') THEN 'review' ELSE ${saasSubscriptionCheckouts.status} END`,
        updatedAt: new Date(),
      })
      .where(eq(saasSubscriptionCheckouts.userId, userId));
  });
}

/** Local entitlement only. Never claim that a processor has stopped collecting. */
async function withdrawErasedOwnerAccess(value: string) {
  const userId = z.string().uuid().parse(value);
  await withUserErasureWrite(db, userId, async (tx) => {
    const [request] = await tx
      .select({ mode: userWriteFences.erasureMode })
      .from(userWriteFences)
      .where(eq(userWriteFences.userId, userId))
      .limit(1)
      .for('share');
    // Imported holds and older fences do not authorize billing changes.
    if (request?.mode !== 'full' && request?.mode !== 'pseudonymize') return;
    const [subject] = await tx
      .select({ banned: user.banned, email: user.email })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1)
      .for('share');
    if (!subject?.banned)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Account revocation required before subscription cleanup',
      });
    if (
      subject.email.endsWith('@gdpr.invalid') ||
      subject.email.endsWith('@anon.local')
    )
      return;

    let after: string | undefined;
    for (;;) {
      // Lock parents in order before rereading memberships. FOR UPDATE also
      // excludes a new member's foreign-key check until this transaction ends.
      const parents: { id: string }[] = await tx
        .select({ id: organization.id })
        .from(organization)
        .where(
          and(
            inArray(
              organization.id,
              tx
                .select({ id: member.organizationId })
                .from(member)
                .where(and(eq(member.userId, userId), eq(member.role, 'owner')))
            ),
            after === undefined ? undefined : gt(organization.id, after)
          )
        )
        .orderBy(asc(organization.id))
        .limit(100)
        .for('update');
      if (!parents.length) break;
      const ids = parents.map((row) => row.id);
      // A concurrent role change or transfer can commit while the parent lock waits.
      // Lock and count the current rows, including duplicate memberships.
      const sole = tx
        .select({ id: member.organizationId })
        .from(member)
        .where(inArray(member.organizationId, ids))
        .groupBy(member.organizationId)
        .having(sql`count(*) = 1`);
      const owners = await tx
        .select({ id: member.organizationId })
        .from(member)
        .where(
          and(
            inArray(member.organizationId, sole),
            eq(member.userId, userId),
            eq(member.role, 'owner')
          )
        )
        .orderBy(asc(member.organizationId))
        .limit(100)
        .for('share');
      if (owners.length) {
        const personal = owners.map((row) => row.id);
        await tx
          .update(saasSubscriptions)
          .set({
            status: SubscriptionStatus.CANCELED,
            cancelAtPeriodEnd: false,
            updatedAt: new Date(),
          })
          .where(
            and(
              inArray(saasSubscriptions.organizationId, personal),
              or(
                inArray(saasSubscriptions.status, [
                  SubscriptionStatus.ACTIVE,
                  SubscriptionStatus.PAST_DUE,
                  SubscriptionStatus.TRIALING,
                ]),
                and(
                  eq(saasSubscriptions.status, SubscriptionStatus.CANCELED),
                  eq(saasSubscriptions.cancelAtPeriodEnd, true)
                )
              )
            )
          );
      }
      if (parents.length < 100) break;
      after = ids[ids.length - 1];
    }
  });
}

/** Named startup wiring stays idempotent across server and route bundles. Merchant credentials are never portable exports. */
export function registerSubscriptionCheckoutPrivacy() {
  registerFiniteAccessPrivacy();
  registerHook('user.anonymize.prepare', withdrawErasedOwnerAccess, {
    id: 'core-subscriptions.personal-access.erase',
  });
  registerHook(
    'user.export',
    async (userId, bundle) => {
      bundle.membershipDecisions = await exportMembershipDecisions(db, userId);
      bundle.subscriptionCheckouts = await exportSubscriptionCheckouts(userId);
      bundle.tokenPackPayments = await exportTokenPackPayments(userId);
    },
    { id: 'core-subscriptions.checkouts.export' }
  );
  registerHook('user.anonymize', eraseSubscriptionCheckoutIdentity, {
    id: 'core-subscriptions.checkouts.erase',
  });
}
