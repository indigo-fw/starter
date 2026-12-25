import type {
  CheckoutAnalyticsOrigin,
  PurchaseCheckoutEvidence,
  PurchaseCheckoutEvidenceReader,
} from '../types/purchase-analytics';
import { prepareGa4Purchase } from './ga4-purchase';
import {
  type PurchaseAnalyticsPolicy,
  bindPurchaseAttribution,
  lockPurchaseConsent,
  readPurchaseAttribution,
} from './purchase-attribution';
import {
  purchaseAttributions as captures,
  checkoutAnalyticsOrigins as origins,
} from './purchase-attribution-record';
import {
  type PurchaseDeliveryState,
  purchaseDeliveries as deliveries,
} from './purchase-delivery-record';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';

assertServerRuntime();

type PreparedPurchase = Extract<
  ReturnType<typeof prepareGa4Purchase>,
  { status: 'prepared' }
>;
type Delivery = typeof deliveries.$inferSelect;
type TerminalState = Exclude<PurchaseDeliveryState, 'pending' | 'sending'>;
const uuid = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase());
const sendTimeoutMs = 5000;
const captureIdentity = {
  id: captures.id,
  nativePaymentId: captures.nativePaymentId,
  userId: captures.userId,
  deploymentId: captures.deploymentId,
  siteId: captures.siteId,
  organizationId: captures.organizationId,
  measurementId: captures.measurementId,
  checkoutId: captures.checkoutId,
  checkoutKind: captures.checkoutKind,
};

export interface PurchaseDeliverySource {
  deploymentId: string;
  /** Check the currently enabled policy and stream for the exact recorded checkout origin. */
  resolvePolicy: (
    origin: Readonly<CheckoutAnalyticsOrigin>
  ) => Promise<PurchaseAnalyticsPolicy | null>;
  readEvidence: PurchaseCheckoutEvidenceReader;
  /** Resolve explicitly known tax and shipping through the same transaction. Null withholds the event. */
  readAmounts: (
    tx: DrizzleDBOrTx,
    evidence: Readonly<PurchaseCheckoutEvidence>
  ) => Promise<{ taxCents: number; shippingCents: number } | null>;
}

export type PurchaseDeliveryTransport = (
  request: {
    measurementId: string;
    payload: PreparedPurchase['measurementPayload'];
  },
  signal: AbortSignal
) => Promise<'submitted' | 'rejected'>;

export interface PurchaseDeliveryConfig extends PurchaseDeliverySource {
  transport: PurchaseDeliveryTransport;
}

function financialDigest(prepared: PreparedPurchase) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        prepared.measurementId,
        prepared.measurementPayload.timestamp_micros,
        prepared.browserEvent.ecommerce,
      ])
    )
    .digest('hex');
}

async function withDeliveryEvidence<T>(
  db: DrizzleDB,
  captureId: string,
  source: PurchaseDeliverySource,
  at: Date,
  operation: (
    tx: DrizzleDBOrTx,
    capture: typeof captures.$inferSelect,
    prepared: PreparedPurchase,
    evidence: PurchaseCheckoutEvidence
  ) => Promise<T>,
  intent: 'purchase' | 'historical' = 'purchase'
) {
  const [candidate] = await db
    .select(captureIdentity)
    .from(captures)
    .where(
      and(
        eq(captures.id, uuid.parse(captureId)),
        eq(captures.deploymentId, uuid.parse(source.deploymentId)),
        gt(captures.expiresAt, at),
        userWritableCondition(sql`${captures.userId}`)
      )
    )
    .limit(1);
  if (!candidate?.nativePaymentId) return null;
  const scope = {
    userId: candidate.userId,
    deploymentId: candidate.deploymentId,
    siteId: candidate.siteId,
    organizationId: candidate.organizationId,
    measurementId: candidate.measurementId,
    checkoutId: candidate.checkoutId,
    checkoutKind: z
      .enum(['subscription', 'token_pack', 'store_order'])
      .parse(candidate.checkoutKind),
  };
  return withUserWrite(db, scope.userId, async (tx) => {
    await lockPurchaseConsent(tx, scope);
    const [origin] = await tx
      .select()
      .from(origins)
      .where(
        and(
          eq(origins.checkoutId, scope.checkoutId),
          eq(origins.checkoutKind, scope.checkoutKind),
          eq(origins.userId, scope.userId),
          eq(origins.organizationId, scope.organizationId),
          eq(origins.deploymentId, scope.deploymentId),
          eq(origins.siteId, scope.siteId),
          eq(origins.measurementId, scope.measurementId)
        )
      )
      .limit(1)
      .for('share');
    if (!origin) return null;
    const policy = await source.resolvePolicy({
      deploymentId: origin.deploymentId,
      siteId: origin.siteId,
      registeredSiteKey: origin.registeredSiteKey,
      requestOrigin: origin.requestOrigin,
      measurementId: origin.measurementId,
    });
    if (!policy) return null;
    // Keep the capture alive through the operation, including against retention cleanup.
    const [locked] = await tx
      .select({ id: captures.id })
      .from(captures)
      .where(eq(captures.id, candidate.id))
      .limit(1)
      .for('share');
    if (!locked) return null;
    const capture = await readPurchaseAttribution(tx, scope, policy, at);
    if (
      !capture?.nativePaymentId ||
      capture.id !== locked.id ||
      capture.paymentKind !== scope.checkoutKind
    )
      return null;
    const evidence = await source.readEvidence(tx, {
      checkoutId: scope.checkoutId,
      checkoutKind: scope.checkoutKind,
      userId: scope.userId,
      organizationId: scope.organizationId,
    });
    if (
      !evidence ||
      (intent === 'purchase'
        ? evidence.state !== 'settled'
        : evidence.state !== 'refunded' ||
          scope.checkoutKind !== 'token_pack') ||
      evidence.userId !== scope.userId ||
      evidence.organizationId !== scope.organizationId ||
      evidence.checkoutId !== scope.checkoutId ||
      evidence.kind !== scope.checkoutKind ||
      evidence.nativePaymentId !== capture.nativePaymentId
    )
      return null;
    const amounts = await source.readAmounts(tx, evidence);
    if (!amounts) return null;
    const paymentScope = {
      deploymentId: scope.deploymentId,
      siteId: scope.siteId,
      organizationId: scope.organizationId,
      measurementId: scope.measurementId,
    };
    const prepared = prepareGa4Purchase(
      {
        payment: {
          scope: paymentScope,
          nativePaymentId: evidence.nativePaymentId,
          kind: evidence.kind,
          // In correction mode reconstruct the original paid event solely to verify its stored financial digest.
          state: 'settled',
          receipt: evidence.receipt,
          taxCents: amounts.taxCents,
          shippingCents: amounts.shippingCents,
        },
        currentAnalyticsConsent: 'granted',
        attribution: {
          scope: paymentScope,
          nativePaymentId: capture.nativePaymentId,
          analyticsConsent: 'granted',
          capturedAt: capture.capturedAt,
          clientId: capture.clientId,
          sessionId: capture.sessionId,
        },
      },
      at
    );
    if (prepared.status !== 'prepared') return null;
    return operation(tx, capture, prepared, evidence);
  });
}

/** Only expose the matching submitted event to the full refund review, never a new purchase dispatch. */
export async function withSubmittedPackRefund<T>(
  db: DrizzleDB,
  transactionId: string,
  source: PurchaseDeliverySource,
  at: Date,
  review: (
    tx: DrizzleDBOrTx,
    prepared: PreparedPurchase,
    evidence: PurchaseCheckoutEvidence,
    delivery: Delivery
  ) => Promise<T>
) {
  const [candidate] = await db
    .select({ captureId: deliveries.captureId })
    .from(deliveries)
    .where(
      and(
        eq(deliveries.transactionId, transactionId),
        eq(deliveries.deploymentId, source.deploymentId),
        eq(deliveries.state, 'submitted')
      )
    )
    .limit(1);
  if (!candidate?.captureId) return null;
  return withDeliveryEvidence(
    db,
    candidate.captureId,
    source,
    at,
    async (tx, capture, prepared, evidence) => {
      if (prepared.transactionId !== transactionId) return null;
      const [delivery] = await tx
        .select()
        .from(deliveries)
        .where(
          and(
            eq(deliveries.transactionId, transactionId),
            eq(deliveries.state, 'submitted'),
            eq(deliveries.deploymentId, source.deploymentId),
            eq(deliveries.captureId, capture.id),
            gt(deliveries.expiresAt, at)
          )
        )
        .limit(1)
        .for('update');
      if (
        !delivery ||
        delivery.financialDigest !== financialDigest(prepared) ||
        !delivery.finishedAt ||
        delivery.finishedAt > at ||
        delivery.expiresAt.getTime() !== capture.expiresAt.getTime()
      )
        return null;
      return review(tx, prepared, evidence, delivery);
    },
    'historical'
  );
}

/** Server-only. The database keeps the transaction identity and financial digest, without copying the payload. */
export async function enqueueBoundGa4Purchase(
  db: DrizzleDB,
  captureId: string,
  source: PurchaseDeliverySource,
  now = new Date()
) {
  return (
    (await withDeliveryEvidence(
      db,
      captureId,
      source,
      z.date().parse(now),
      async (tx, capture, prepared) => {
        const digest = financialDigest(prepared);
        const [inserted] = await tx
          .insert(deliveries)
          .values({
            transactionId: prepared.transactionId,
            deploymentId: capture.deploymentId,
            captureId: capture.id,
            financialDigest: digest,
            state: 'pending',
            readyAt: now,
            expiresAt: capture.expiresAt,
          })
          .onConflictDoNothing()
          .returning({ transactionId: deliveries.transactionId });
        if (inserted)
          return {
            status: 'queued' as const,
            transactionId: inserted.transactionId,
          };
        const [existing] = await tx
          .select()
          .from(deliveries)
          .where(eq(deliveries.transactionId, prepared.transactionId))
          .limit(1);
        if (
          !existing ||
          existing.deploymentId !== capture.deploymentId ||
          existing.financialDigest !== digest ||
          (existing.captureId !== null && existing.captureId !== capture.id)
        )
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Purchase delivery identity or financial evidence changed',
          });
        return {
          status: 'existing' as const,
          transactionId: existing.transactionId,
        };
      }
    )) ?? { status: 'skipped' as const }
  );
}

/** A cursor lets a worker revisit unpaid checkouts without blocking newer eligible purchases. */
export async function discoverGa4Purchases(
  db: DrizzleDB,
  source: PurchaseDeliverySource,
  after: string | null,
  now = new Date()
) {
  const at = z.date().parse(now);
  const rows = await db
    .select({ capture: captureIdentity, origin: origins })
    .from(captures)
    .innerJoin(
      origins,
      and(
        eq(origins.checkoutId, captures.checkoutId),
        eq(origins.checkoutKind, captures.checkoutKind),
        eq(origins.userId, captures.userId),
        eq(origins.organizationId, captures.organizationId),
        eq(origins.deploymentId, captures.deploymentId),
        eq(origins.siteId, captures.siteId),
        eq(origins.measurementId, captures.measurementId)
      )
    )
    .leftJoin(deliveries, eq(deliveries.captureId, captures.id))
    .where(
      and(
        eq(captures.deploymentId, uuid.parse(source.deploymentId)),
        gt(captures.expiresAt, at),
        userWritableCondition(sql`${captures.userId}`),
        isNull(deliveries.transactionId),
        after ? gt(captures.id, uuid.parse(after)) : undefined
      )
    )
    .orderBy(asc(captures.id))
    .limit(25);
  let queued = 0;
  let failed = 0;
  for (const { capture, origin } of rows) {
    try {
      if (!capture.nativePaymentId) {
        const policy = await source.resolvePolicy({
          deploymentId: origin.deploymentId,
          siteId: origin.siteId,
          registeredSiteKey: origin.registeredSiteKey,
          requestOrigin: origin.requestOrigin,
          measurementId: origin.measurementId,
        });
        if (!policy) continue;
        const bound = await bindPurchaseAttribution(
          db,
          {
            policy,
            scope: {
              userId: capture.userId,
              deploymentId: capture.deploymentId,
              siteId: capture.siteId,
              organizationId: capture.organizationId,
              measurementId: capture.measurementId,
              checkoutId: capture.checkoutId,
              checkoutKind: z
                .enum(['subscription', 'token_pack', 'store_order'])
                .parse(capture.checkoutKind),
            },
          },
          source.readEvidence,
          at
        );
        if (bound.status === 'skipped') continue;
      }
      if (
        (await enqueueBoundGa4Purchase(db, capture.id, source, at)).status ===
        'queued'
      )
        queued++;
    } catch {
      // One checkout requiring reconciliation must not stop the scan or expose identifiers in logs.
      failed++;
    }
  }
  return {
    after: rows.length === 25 ? (rows.at(-1)?.capture.id ?? null) : null,
    queued,
    failed,
  };
}

async function claimNext(db: DrizzleDB, deploymentId: string, now: Date) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ transactionId: deliveries.transactionId })
      .from(deliveries)
      .where(
        and(
          eq(deliveries.deploymentId, deploymentId),
          eq(deliveries.state, 'pending'),
          lte(deliveries.readyAt, now),
          gt(deliveries.expiresAt, now)
        )
      )
      .orderBy(asc(deliveries.readyAt), asc(deliveries.transactionId))
      .limit(1)
      .for('update', { skipLocked: true });
    if (!row) return null;
    const [claimed] = await tx
      .update(deliveries)
      .set({
        state: 'sending',
        attemptId: crypto.randomUUID(),
        attemptStartedAt: now,
      })
      .where(eq(deliveries.transactionId, row.transactionId))
      .returning();
    return claimed ?? null;
  });
}

function ownedAttempt(claim: Delivery) {
  return and(
    eq(deliveries.transactionId, claim.transactionId),
    eq(deliveries.state, 'sending'),
    eq(deliveries.attemptId, uuid.parse(claim.attemptId))
  );
}

async function finishAttempt(
  tx: DrizzleDB | DrizzleDBOrTx,
  claim: Delivery,
  state: TerminalState | 'pending',
  now: Date
) {
  const [updated] = await tx
    .update(deliveries)
    .set({
      state,
      attemptId: null,
      attemptStartedAt: null,
      finishedAt: state === 'pending' ? null : now,
      ...(state === 'pending'
        ? { readyAt: new Date(now.getTime() + 30_000) }
        : {}),
    })
    .where(ownedAttempt(claim))
    .returning({ state: deliveries.state });
  return updated?.state ?? 'superseded';
}

/** Commit the attempt before I/O. A lost outcome becomes uncertain and never gets automatically resent. */
export async function deliverNextGa4Purchase(
  db: DrizzleDB,
  source: PurchaseDeliverySource,
  transport: PurchaseDeliveryTransport,
  clock = () => new Date()
) {
  const claim = await claimNext(
    db,
    uuid.parse(source.deploymentId),
    z.date().parse(clock())
  );
  if (!claim) return 'empty';
  let transportStarted = false;
  try {
    if (claim.captureId) {
      const result = await withDeliveryEvidence(
        db,
        claim.captureId,
        source,
        z.date().parse(clock()),
        async (tx, capture, prepared) => {
          const [current] = await tx
            .select({ captureId: deliveries.captureId })
            .from(deliveries)
            .where(ownedAttempt(claim))
            .limit(1)
            .for('update');
          if (!current) return 'superseded';
          const remaining = claim.expiresAt.getTime() - clock().getTime();
          if (
            current.captureId !== capture.id ||
            prepared.transactionId !== claim.transactionId ||
            financialDigest(prepared) !== claim.financialDigest ||
            remaining <= 0
          )
            return finishAttempt(tx, claim, 'cancelled', clock());
          const controller = new AbortController();
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            transportStarted = true;
            const result = await Promise.race([
              transport(
                {
                  measurementId: prepared.measurementId,
                  payload: prepared.measurementPayload,
                },
                controller.signal
              ),
              new Promise<'uncertain'>((resolve) => {
                timeout = setTimeout(
                  () => {
                    controller.abort();
                    resolve('uncertain');
                  },
                  Math.min(sendTimeoutMs, remaining)
                );
              }),
            ]);
            return await finishAttempt(
              tx,
              claim,
              result === 'submitted' || result === 'rejected'
                ? result
                : 'uncertain',
              clock()
            );
          } finally {
            clearTimeout(timeout);
          }
        }
      );
      if (result) return result;
    }
    return finishAttempt(db, claim, 'cancelled', clock());
  } catch {
    return finishAttempt(
      db,
      claim,
      transportStarted ? 'uncertain' : 'pending',
      clock()
    );
  }
}

/** Recover abandoned attempts and expire bounded batches of deduplication receipts. */
export async function maintainGa4PurchaseDeliveries(
  db: DrizzleDB,
  now = new Date()
) {
  const at = z.date().parse(now);
  return db.transaction(async (tx) => {
    const abandoned = await tx
      .select({ id: deliveries.transactionId })
      .from(deliveries)
      .where(
        and(
          eq(deliveries.state, 'sending'),
          lte(deliveries.attemptStartedAt, new Date(at.getTime() - 60_000))
        )
      )
      .orderBy(asc(deliveries.attemptStartedAt))
      .limit(100)
      .for('update', { skipLocked: true });
    if (abandoned.length)
      await tx
        .update(deliveries)
        .set({
          state: 'uncertain',
          attemptId: null,
          attemptStartedAt: null,
          finishedAt: at,
        })
        .where(
          inArray(
            deliveries.transactionId,
            abandoned.map(({ id }) => id)
          )
        );
    const expired = await tx
      .select({ id: deliveries.transactionId })
      .from(deliveries)
      .where(
        and(
          lte(deliveries.expiresAt, at),
          inArray(deliveries.state, [
            'pending',
            'submitted',
            'rejected',
            'uncertain',
            'cancelled',
          ])
        )
      )
      .orderBy(asc(deliveries.expiresAt))
      .limit(500)
      .for('update', { skipLocked: true });
    if (expired.length)
      await tx.delete(deliveries).where(
        inArray(
          deliveries.transactionId,
          expired.map(({ id }) => id)
        )
      );
    return { abandoned: abandoned.length, expired: expired.length };
  });
}
