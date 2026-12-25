import { recordVerifiedCheckoutPayment } from './checkout-payment-link';
import { subscriptionCheckoutPaymentLinks as paymentLinks } from './checkout-payment-link-record';
import { finalizeDiscountUsage } from './discount-service';
import { findSubscriptionPeriodPaymentGrant } from './payment-grant-evidence';
import { getEntitlementSubscription } from './subscription-access';
import { assertReservedFirstCharge } from './subscription-checkout';
import { TRPCError } from '@trpc/server';
import {
  and,
  asc,
  count,
  eq,
  exists,
  inArray,
  isNull,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { checkoutAnalyticsOrigins as origins } from '@/core-payments/lib/purchase-attribution-record';
import type { WebhookEvent } from '@/core-payments/types/payment';
import type { CheckoutInspection } from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import {
  saasSubscriptionCheckouts as checkouts,
  saasDiscountCodes,
  saasDiscountUsages,
  saasSubscriptions,
} from '@/core-subscriptions/schema/subscriptions';
import {
  BillingCheckoutKind as Kind,
  CheckoutPaymentStatus as Payment,
  SubscriptionCheckoutStatus as Status,
  erasedCheckoutOwner,
} from '@/core-subscriptions/types/checkout';
import { personalErasureRequestedAt } from '@/core/lib/analytics/personal-erasure';
import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { SYSTEM_ACTOR, logAudit } from '@/core/lib/infra/audit';
import { type DbClient, type DrizzleDBOrTx, db } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { organization } from '@/server/db/schema/organization';

const referenceSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9_:-]+$/);
const states = [
  'pending',
  'unknown',
  'accepted',
  'failed',
  'refunded',
  'trial',
] as const;
type Checkout = typeof checkouts.$inferSelect;
type ReconcileInput = {
  id: string;
  providerReference?: string;
  paymentReference?: string;
};
function refuse(message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}
function metadataMatches(
  row: Checkout,
  value: Record<string, unknown>
): boolean {
  return (
    value.billingCheckoutId === row.id &&
    value.orgId === row.organizationId &&
    value.userId === row.userId &&
    (row.kind === Kind.TOKEN_PACK
      ? value.type === 'token_pack' && value.packId === row.packId
      : value.type === undefined && value.planId === row.planId)
  );
}
function requireInspection(
  row: Checkout,
  inspection: CheckoutInspection,
  reference: string
) {
  if (
    inspection.providerReference !== reference ||
    !states.includes(inspection.state) ||
    inspection.mode !==
      (row.kind === Kind.TOKEN_PACK ? 'payment' : 'subscription') ||
    !metadataMatches(row, inspection.metadata)
  )
    refuse('Processor checkout ownership or product does not match');
  const event = inspection.event;
  if (inspection.state === 'unknown' || inspection.state === 'pending') {
    if (event)
      refuse('Unconfirmed inspection must not contain a fulfilment event');
    return null;
  }
  if (
    !event ||
    event.checkoutPaymentStatus !==
      (inspection.state === 'trial' ? undefined : inspection.state) ||
    event.organizationId !== row.organizationId
  )
    refuse('Processor inspection has no matching verified settlement');
  const raw = event.providerData?.metadata ?? event.providerData;
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !metadataMatches(row, z.record(z.string().max(64), z.unknown()).parse(raw))
  )
    refuse('Processor event ownership differs from the checkout');
  const type =
    inspection.state === 'failed'
      ? 'payment.failed'
      : row.kind === Kind.TOKEN_PACK
        ? inspection.state === 'refunded'
          ? 'payment.refunded'
          : 'payment.completed'
        : 'subscription.activated';
  if (
    event.type !== type ||
    (row.kind === Kind.SUBSCRIPTION &&
      (inspection.state === 'refunded' ||
        event.planId !== row.planId ||
        (inspection.state !== 'failed' && event.interval !== row.interval)))
  )
    refuse('Processor event does not match the reserved checkout');
  if (inspection.state === 'accepted' || inspection.state === 'refunded') {
    const receipt = z
      .object({
        reference: referenceSchema,
        amountCents: z.number().int().positive().max(2147483647),
        currency: z.string().regex(/^[a-z]{3}$/),
        paidAt: z.date(),
      })
      .safeParse(event.paymentReceipt);
    if (!receipt.success)
      refuse('Processor settlement requires complete stable payment evidence');
    if (
      row.kind === Kind.TOKEN_PACK &&
      (receipt.data.amountCents !== row.amountCents ||
        receipt.data.currency !== row.currency)
    )
      refuse('Processor payment differs from the reserved token-pack quote');
  }
  if (row.kind === Kind.SUBSCRIPTION && inspection.state !== 'failed') {
    assertReservedFirstCharge(row, event);
    const activation = z
      .object({
        providerSubscriptionId: z.string().min(1).max(255),
        providerCustomerId: z.string().min(1).max(255),
        periodStart: z.date(),
        periodEnd: z.date(),
        status: z.literal(inspection.state === 'trial' ? 'trialing' : 'active'),
      })
      .safeParse(event);
    if (
      !activation.success ||
      activation.data.periodEnd <= activation.data.periodStart
    )
      refuse(
        'Recovered subscription requires its complete original eligible term'
      );
  }
  return { ...event, providerCheckoutReference: reference };
}
function sameQuote(a: Checkout, b: Checkout) {
  return (
    a.organizationId === b.organizationId &&
    a.userId === b.userId &&
    a.providerId === b.providerId &&
    a.kind === b.kind &&
    a.planId === b.planId &&
    a.interval === b.interval &&
    a.packId === b.packId &&
    a.expectedAllowance === b.expectedAllowance &&
    a.amountCents === b.amountCents &&
    a.currency === b.currency &&
    a.discountUsageId === b.discountUsageId
  );
}

function isErasedFirstCharge(row: Checkout) {
  return (
    row.userId === erasedCheckoutOwner &&
    row.kind === Kind.SUBSCRIPTION &&
    row.discountUsageId !== null &&
    row.amountCents !== null &&
    row.amountCents > 0 &&
    row.currency !== null &&
    /^[a-z]{3}$/.test(row.currency) &&
    row.checkoutUrl === null &&
    row.subscriptionId === null &&
    !row.allowanceCredited &&
    (row.status === Status.REVIEW || row.status === Status.FAILED)
  );
}

function checkoutResult(
  row: Pick<Checkout, 'id' | 'status' | 'paymentStatus' | 'allowanceCredited'>
) {
  return {
    id: row.id,
    status: row.status,
    paymentStatus: row.paymentStatus,
    allowanceCredited: row.allowanceCredited,
  };
}

type AuthorizeInspection = (tx?: DrizzleDBOrTx) => Promise<void>;
async function reconcileErasedFirstCharge(
  original: Checkout,
  input: ReconcileInput,
  actorId: string,
  authorize?: AuthorizeInspection
) {
  const usageId = original.discountUsageId;
  if (!isErasedFirstCharge(original) || !usageId)
    refuse('Erased checkout identity requires separate financial review');
  const reference = original.providerReference;
  if (
    !reference ||
    (input.providerReference !== undefined &&
      input.providerReference !== reference)
  )
    refuse('Erased checkout requires its retained processor reference');
  const provider = await getSubscriptionsDeps().getProvider?.(
    original.providerId
  );
  if (
    !provider?.inspectErasedCheckout ||
    provider.config.id !== original.providerId
  )
    refuse('Processor does not support erased checkout inspection');
  await authorize?.();
  const observed = await provider.inspectErasedCheckout({
    providerReference: referenceSchema.parse(reference),
    expectedCheckoutId: original.id,
    ...(input.paymentReference && {
      paymentReference: referenceSchema.parse(input.paymentReference),
    }),
  });
  if (
    !['pending', 'unknown', 'accepted', 'failed'].includes(observed.state) ||
    observed.providerReference !== reference ||
    observed.checkoutId !== original.id ||
    observed.organizationId !== original.organizationId ||
    observed.planId !== original.planId ||
    observed.discountUsageId !== usageId ||
    !observed.exactFirstCharge
  )
    refuse('Processor evidence does not match the erased checkout');

  let proof: string | null = null;
  if (observed.state === 'accepted') {
    if (
      observed.interval !== original.interval ||
      observed.amountCents !== original.amountCents ||
      observed.currency !== original.currency ||
      !referenceSchema.safeParse(observed.paymentReference).success
    )
      refuse('Processor payment differs from the erased first-charge quote');
    proof =
      'sha256:' +
      createHash('sha256')
        .update(
          JSON.stringify([
            'erased-first-charge-v1',
            original.providerId,
            reference,
            observed.paymentReference,
          ])
        )
        .digest('hex');
  }
  const result = await db.transaction(async (tx) => {
    await authorize?.(tx);
    // Use the same code-before-usage lock order as reservation and finalization.
    const [binding] = await tx
      .select({ codeId: saasDiscountUsages.discountCodeId })
      .from(saasDiscountUsages)
      .where(eq(saasDiscountUsages.id, usageId))
      .limit(1);
    if (!binding) refuse('Erased checkout discount reservation is missing');
    const [code] = await tx
      .select({
        currentUses: saasDiscountCodes.currentUses,
        maxUses: saasDiscountCodes.maxUses,
      })
      .from(saasDiscountCodes)
      .where(eq(saasDiscountCodes.id, binding.codeId))
      .limit(1)
      .for('no key update');
    const [row] = await tx
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, original.id))
      .limit(1)
      .for('update');
    const [usage] = await tx
      .select()
      .from(saasDiscountUsages)
      .where(eq(saasDiscountUsages.id, usageId))
      .limit(1)
      .for('update');
    if (
      !code ||
      !row ||
      !sameQuote(original, row) ||
      !isErasedFirstCharge(row) ||
      row.providerReference !== reference ||
      !usage ||
      usage.userId !== erasedCheckoutOwner ||
      usage.planId !== row.planId ||
      usage.discountCodeId !== binding.codeId
    )
      refuse('Erased checkout changed during processor inspection');
    const unchanged = { applied: false, checkout: checkoutResult(row) };
    if (observed.state === 'pending' || observed.state === 'unknown')
      return unchanged;
    if (
      proof !== null &&
      usage.usedAt &&
      usage.transactionId === proof &&
      row.paymentStatus === Payment.ACCEPTED
    )
      return unchanged;
    if (
      observed.state === 'failed' &&
      !usage.usedAt &&
      row.status === Status.FAILED &&
      row.paymentStatus === Payment.FAILED
    )
      return unchanged;
    if (
      row.status !== Status.REVIEW ||
      usage.usedAt ||
      usage.transactionId ||
      (row.paymentStatus !== Payment.UNKNOWN &&
        !(proof && row.paymentStatus === Payment.ACCEPTED))
    )
      refuse(
        'Conflicting processor outcome requires separate financial review'
      );
    if (proof && code.maxUses !== null && code.currentUses >= code.maxUses)
      refuse(
        'Erased checkout discount capacity requires separate financial review'
      );
    const status = proof ? Status.REVIEW : Status.FAILED;
    const paymentStatus = proof ? Payment.ACCEPTED : Payment.FAILED;
    const now = new Date();
    await tx
      .update(checkouts)
      .set({
        status,
        paymentStatus,
        lastInspectionAt: now,
        lastInspectionState: proof ? 'accepted' : 'failed',
        updatedAt: now,
      })
      .where(eq(checkouts.id, row.id));
    if (proof) await finalizeDiscountUsage(tx, usageId, proof, row.id);
    await tx.insert(cmsAuditLog).values({
      userId: actorId === SYSTEM_ACTOR ? null : actorId,
      action: 'billing.checkout.erased',
      entityType: 'billing_checkout',
      entityId: row.id,
      metadata: {
        providerId: row.providerId,
        inspection: observed.state,
        ...(actorId === SYSTEM_ACTOR && { actor: SYSTEM_ACTOR }),
      },
    });
    return {
      applied: true,
      checkout: checkoutResult({ ...row, status, paymentStatus }),
    };
  });
  return { inspection: observed.state, ...result };
}

export async function listCheckoutReviews(
  input: {
    page: number;
    pageSize: number;
    includeResolved: boolean;
  },
  reader: DbClient = db
) {
  const where = input.includeResolved
    ? undefined
    : inArray(checkouts.status, [
        Status.CREATING,
        Status.PENDING,
        Status.REVIEW,
      ]);
  const [rows, totals] = await Promise.all([
    reader
      .select({
        id: checkouts.id,
        organizationId: sql<
          string | null
        >`CASE WHEN ${checkouts.userId} = ${erasedCheckoutOwner} THEN NULL ELSE ${checkouts.organizationId} END`,
        organizationName: sql<
          string | null
        >`CASE WHEN ${checkouts.userId} = ${erasedCheckoutOwner} OR ${personalErasureRequestedAt(checkouts.organizationId)} IS NOT NULL THEN NULL ELSE ${organization.name} END`,
        recoveryBlocked: sql<boolean>`(${checkouts.userId} <> ${erasedCheckoutOwner} AND NOT (${userWritableCondition(sql`${checkouts.userId}`)}))`,
        erased: sql<boolean>`${checkouts.userId} = ${erasedCheckoutOwner}`,
        erasedRecoveryAvailable: sql<boolean>`(${checkouts.userId} = ${erasedCheckoutOwner} AND ${checkouts.kind} = ${Kind.SUBSCRIPTION} AND ${checkouts.discountUsageId} IS NOT NULL AND ${checkouts.amountCents} IS NOT NULL AND ${checkouts.providerReference} IS NOT NULL AND ${checkouts.subscriptionId} IS NULL AND NOT ${checkouts.allowanceCredited} AND ${checkouts.status} IN (${Status.REVIEW}, ${Status.FAILED}))`,
        providerId: checkouts.providerId,
        providerReference: checkouts.providerReference,
        kind: checkouts.kind,
        planId: checkouts.planId,
        packId: checkouts.packId,
        interval: checkouts.interval,
        status: checkouts.status,
        paymentStatus: checkouts.paymentStatus,
        expectedAllowance: checkouts.expectedAllowance,
        allowanceCredited: checkouts.allowanceCredited,
        createdAt: checkouts.createdAt,
        lastInspectionAt: checkouts.lastInspectionAt,
        lastInspectionState: checkouts.lastInspectionState,
      })
      .from(checkouts)
      .leftJoin(organization, eq(organization.id, checkouts.organizationId))
      .where(where)
      .orderBy(asc(checkouts.createdAt), asc(checkouts.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
    reader.select({ count: count() }).from(checkouts).where(where).limit(1),
  ]);
  return {
    rows,
    total: totals[0]?.count ?? 0,
    page: input.page,
    pageSize: input.pageSize,
  };
}

/** Inspect the processor, then replay only verified owned evidence through normal fulfilment. No manual reset. */
export async function reconcileCheckout(
  input: ReconcileInput,
  actorId: string,
  authorize?: AuthorizeInspection
) {
  await authorize?.();
  const id = z.string().uuid().parse(input.id);
  const [original] = await db
    .select()
    .from(checkouts)
    .where(eq(checkouts.id, id))
    .limit(1);
  if (!original)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Checkout not found' });
  if (original.userId === erasedCheckoutOwner)
    return reconcileErasedFirstCharge(original, input, actorId, authorize);
  if (!z.string().uuid().safeParse(original.userId).success)
    refuse('Erased checkout identity requires separate financial review');
  const rawReference = input.providerReference ?? original.providerReference;
  if (!rawReference)
    refuse(
      'A processor checkout reference is required for verified inspection'
    );
  const reference = referenceSchema.parse(rawReference);
  if (original.providerReference && original.providerReference !== reference)
    refuse('Checkout already has a different processor reference');
  const deps = getSubscriptionsDeps();
  if (!deps.dispatchPaymentEvent)
    refuse('Verified payment fulfilment is not configured');
  const provider = await deps.getProvider?.(original.providerId);
  if (!provider?.inspectCheckout || provider.config.id !== original.providerId)
    refuse('This processor does not support verified checkout inspection');
  // A local hold makes ordinary fulfilment impossible. Check before contacting
  // the processor, and retain the transaction fence after inspection for races.
  const [available] = await db
    .select({ id: checkouts.id })
    .from(checkouts)
    .where(
      and(
        eq(checkouts.id, original.id),
        eq(checkouts.userId, original.userId),
        userWritableCondition(original.userId)
      )
    )
    .limit(1);
  if (!available)
    refuse('Account writes are blocked or checkout ownership changed');
  await authorize?.();
  // Disabled payment methods may still settle prior agreements; this never creates a charge.
  const inspection = await provider.inspectCheckout({
    providerReference: reference,
    expectedCheckoutId: original.id,
    ...(input.paymentReference && {
      paymentReference: referenceSchema.parse(input.paymentReference),
    }),
  });
  const event = requireInspection(original, inspection, reference);
  const latest = await withUserWrite(db, original.userId, async (tx) => {
    await authorize?.(tx);
    const [row] = await tx
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, id))
      .limit(1)
      .for('update');
    if (
      !row ||
      !sameQuote(original, row) ||
      (row.providerReference && row.providerReference !== reference)
    )
      refuse('Checkout identity changed during processor inspection');
    await tx
      .update(checkouts)
      .set({
        providerReference: reference,
        lastInspectionAt: new Date(),
        lastInspectionState: inspection.state,
        updatedAt: new Date(),
      })
      .where(eq(checkouts.id, id));
    return row;
  });
  if (
    event &&
    latest.paymentStatus === Payment.REFUNDED &&
    inspection.state === 'accepted'
  )
    refuse('A refunded checkout cannot be approved again');
  const alreadyApplied =
    event &&
    (((inspection.state === 'accepted' || inspection.state === 'trial') &&
      latest.status === Status.FULFILLED &&
      (inspection.state === 'trial' ||
        latest.paymentStatus === Payment.ACCEPTED)) ||
      (inspection.state === 'refunded' && latest.status === Status.REFUNDED) ||
      (inspection.state === 'failed' &&
        latest.paymentStatus !== Payment.UNKNOWN));
  let applied = false;
  try {
    if (event && !alreadyApplied) {
      await authorize?.();
      await deps.dispatchPaymentEvent({
        event,
        providerId: original.providerId,
        eventId:
          'checkout-reconcile:' +
          createHash('sha256')
            .update(
              JSON.stringify({
                id,
                state: inspection.state,
                reference: event.paymentReceipt?.reference ?? reference,
              })
            )
            .digest('hex'),
      });
      applied = true;
    }
  } finally {
    logAudit({
      db,
      userId: actorId,
      action: 'billing.checkout.reconcile',
      entityType: 'billing_checkout',
      entityId: id,
      metadata: {
        providerId: original.providerId,
        providerReference: reference,
        inspection: inspection.state,
        applied,
      },
    });
  }
  const [current] = await db
    .select({
      id: checkouts.id,
      status: checkouts.status,
      paymentStatus: checkouts.paymentStatus,
      allowanceCredited: checkouts.allowanceCredited,
    })
    .from(checkouts)
    .where(eq(checkouts.id, id))
    .limit(1);
  return { inspection: inspection.state, applied, checkout: current ?? null };
}

/** Confirm an already activated checkout from its original invoice, without repeating activation side effects. */
export async function confirmPaidSubscriptionCheckout(
  event: WebhookEvent,
  providerId: string
): Promise<void> {
  const deps = getSubscriptionsDeps();
  if (
    !deps.getProvider ||
    !event.providerSubscriptionId ||
    !event.paymentReceipt
  )
    return;
  const hintedId = z.string().uuid().safeParse(event.originalCheckoutId);
  const originalCheckoutId =
    providerId === 'stripe' && hintedId.success ? hintedId.data : undefined;
  const trackedOriginal = originalCheckoutId
    ? exists(
        db
          .select({ id: origins.id })
          .from(origins)
          .where(
            and(
              eq(origins.checkoutId, checkouts.id),
              eq(origins.checkoutKind, Kind.SUBSCRIPTION),
              eq(origins.organizationId, checkouts.organizationId),
              eq(origins.userId, checkouts.userId)
            )
          )
          .limit(1)
      )
    : undefined;
  const unresolved = inArray(checkouts.status, [
    Status.CREATING,
    Status.PENDING,
    Status.REVIEW,
  ]);
  const [found] = await db
    .select({ checkout: checkouts, subscriptionId: saasSubscriptions.id })
    .from(checkouts)
    .innerJoin(
      saasSubscriptions,
      and(
        or(
          eq(saasSubscriptions.id, checkouts.subscriptionId),
          trackedOriginal &&
            and(trackedOriginal, isNull(checkouts.subscriptionId))
        ),
        eq(saasSubscriptions.organizationId, checkouts.organizationId),
        eq(saasSubscriptions.providerId, checkouts.providerId)
      )
    )
    .where(
      and(
        eq(checkouts.kind, Kind.SUBSCRIPTION),
        eq(checkouts.providerId, providerId),
        eq(
          saasSubscriptions.providerSubscriptionId,
          event.providerSubscriptionId
        ),
        event.organizationId
          ? eq(checkouts.organizationId, event.organizationId)
          : undefined,
        originalCheckoutId ? eq(checkouts.id, originalCheckoutId) : undefined,
        or(
          unresolved,
          trackedOriginal &&
            and(
              trackedOriginal,
              eq(checkouts.status, Status.FULFILLED),
              eq(checkouts.paymentStatus, Payment.ACCEPTED),
              notExists(
                db
                  .select({ id: paymentLinks.checkoutId })
                  .from(paymentLinks)
                  .where(eq(paymentLinks.checkoutId, checkouts.id))
                  .limit(1)
              )
            )
        )
      )
    )
    .limit(1);
  const original = found?.checkout;
  const originalReference = original?.providerReference;
  // Legacy/custom integrations without original checkout inspection retain their explicit operator boundary.
  if (!found || !original || !originalReference) return;
  const provider = await deps.getProvider(providerId);
  if (!provider?.inspectCheckout) return;
  if (provider.config.id !== providerId)
    refuse('Processor identity differs from the checkout');
  if (!z.string().uuid().safeParse(original.userId).success)
    refuse('Erased checkout identity requires separate financial review');
  const inspection = await provider.inspectCheckout({
    providerReference: originalReference,
    expectedCheckoutId: original.id,
  });
  const verified = requireInspection(original, inspection, originalReference);
  if (!verified || inspection.state !== 'accepted')
    refuse('Original checkout payment confirmation is unavailable');
  // A valid later renewal can credit its own receipt, but cannot close an older checkout.
  if (verified.paymentReceipt?.reference !== event.paymentReceipt.reference)
    return;
  if (
    verified.providerSubscriptionId !== event.providerSubscriptionId ||
    verified.planId !== event.planId ||
    verified.interval !== event.interval ||
    verified.periodStart?.getTime() !== event.periodStart?.getTime() ||
    verified.periodEnd?.getTime() !== event.periodEnd?.getTime() ||
    verified.paymentReceipt.amountCents !== event.paymentReceipt.amountCents ||
    verified.paymentReceipt.currency !== event.paymentReceipt.currency ||
    verified.paymentReceipt.paidAt.getTime() !==
      event.paymentReceipt.paidAt.getTime()
  )
    refuse('Original invoice differs from the paid callback');
  const confirmed = await withUserWrite(db, original.userId, async (tx) => {
    const [row] = await tx
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, original.id))
      .limit(1)
      .for('update');
    if (
      !row ||
      !sameQuote(original, row) ||
      (row.subscriptionId !== found.subscriptionId &&
        !(
          row.subscriptionId === null &&
          original.subscriptionId === null &&
          originalCheckoutId
        )) ||
      row.providerReference !== original.providerReference
    )
      refuse('Checkout identity changed during processor inspection');
    if (row.paymentStatus === Payment.REFUNDED)
      refuse('A refunded checkout cannot be approved again');
    const fulfilled = row.status === Status.FULFILLED;
    if (
      fulfilled
        ? row.paymentStatus !== Payment.ACCEPTED
        : ![Status.CREATING, Status.PENDING, Status.REVIEW].includes(
            row.status as Status
          )
    )
      return false;
    const [sub] = await tx
      .select()
      .from(saasSubscriptions)
      .where(
        and(
          eq(saasSubscriptions.id, found.subscriptionId),
          eq(saasSubscriptions.organizationId, row.organizationId),
          eq(saasSubscriptions.providerId, providerId)
        )
      )
      .limit(1)
      .for('share');
    if (
      !sub ||
      sub.providerSubscriptionId !== verified.providerSubscriptionId ||
      sub.providerCustomerId !== verified.providerCustomerId ||
      sub.planId !== verified.planId ||
      sub.interval !== verified.interval ||
      sub.currentPeriodStart?.getTime() !== verified.periodStart?.getTime() ||
      sub.currentPeriodEnd?.getTime() !== verified.periodEnd?.getTime()
    )
      refuse('Checkout subscription changed during payment confirmation');
    const receipt = await findSubscriptionPeriodPaymentGrant(tx, sub);
    if (
      !receipt ||
      receipt.paymentReference !== event.paymentReceipt?.reference ||
      receipt.tokenAmount < row.expectedAllowance
    )
      refuse('Original checkout allowance credit requires reconciliation');
    const entitlement = await getEntitlementSubscription(
      row.organizationId,
      new Date(),
      { tx }
    );
    if (entitlement?.id !== sub.id)
      refuse('Checkout subscription is no longer eligible');
    if (!fulfilled)
      await tx
        .update(checkouts)
        .set({
          subscriptionId: sub.id,
          status: Status.FULFILLED,
          paymentStatus: Payment.ACCEPTED,
          allowanceCredited: true,
          processedAt: new Date(),
          lastInspectionAt: new Date(),
          lastInspectionState: inspection.state,
          updatedAt: new Date(),
        })
        .where(eq(checkouts.id, row.id));
    await recordVerifiedCheckoutPayment(
      tx,
      row.userId,
      {
        checkoutId: row.id,
        organizationId: row.organizationId,
        providerId,
        providerCheckoutReference: originalReference,
        subscriptionId: sub.id,
        receipt: {
          reference: receipt.paymentReference,
          amountCents: receipt.amountCents,
          currency: receipt.currency,
          paidAt: receipt.paidAt,
        },
      },
      verified.paymentAmounts
    );
    if (!fulfilled && row.discountUsageId)
      await finalizeDiscountUsage(
        tx,
        row.discountUsageId,
        event.providerSubscriptionId ?? '',
        row.id
      );
    return !fulfilled;
  });
  if (confirmed)
    logAudit({
      db,
      userId: 'system',
      action: 'billing.checkout.confirm',
      entityType: 'billing_checkout',
      entityId: original.id,
      metadata: {
        providerId,
        paymentReference: event.paymentReceipt.reference,
      },
    });
}
