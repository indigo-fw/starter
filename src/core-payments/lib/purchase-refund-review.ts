import type {
  PurchaseCheckoutEvidence,
  PurchaseCheckoutSelection,
} from '../types/purchase-analytics';
import {
  type PurchaseDeliverySource,
  withSubmittedPackRefund,
} from './purchase-delivery';
import { purchaseRefundReviews as reviews } from './purchase-delivery-record';
import {
  type SettlementScope,
  externalSettlementRecordSchema,
  reconcileSettlementEvidence,
  settlementScopeSchema,
  settlementTimestampSchema,
} from './settlement-evidence';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';

assertServerRuntime();

export interface PackRefundSource extends PurchaseDeliverySource {
  readEvidence: (
    tx: DrizzleDBOrTx,
    scope: Readonly<PurchaseCheckoutSelection>
  ) => Promise<
    (PurchaseCheckoutEvidence & { state: 'refunded'; refundedAt: Date }) | null
  >;
  /** Trusted original merchant configuration, independent of the supplied export. */
  settlementScope: (
    receipt: Readonly<PurchaseCheckoutEvidence>
  ) => SettlementScope | null;
}
const snapshotSchema = z
  .object({
    asOf: settlementTimestampSchema,
    external: z.array(externalSettlementRecordSchema).min(1).max(1000),
  })
  .strict();
type Snapshot = z.infer<typeof snapshotSchema>;
export type PackRefundTransport = (
  request: {
    measurementId: string;
    payload: {
      client_id: string;
      consent: { ad_user_data: 'DENIED'; ad_personalization: 'DENIED' };
      events: {
        name: 'refund';
        params: {
          transaction_id: string;
          currency: string;
          value: number;
          tax: number;
          shipping: number;
          items: { item_id: string; price: number; quantity: number }[];
        };
      }[];
    };
  },
  signal: AbortSignal
) => Promise<'submitted' | 'rejected'>;

function consistent(
  payment: PurchaseCheckoutEvidence,
  source: PackRefundSource,
  snapshot: Snapshot,
  finishedAt: Date | null
) {
  const scope = settlementScopeSchema.safeParse(
    source.settlementScope(payment)
  );
  if (
    !scope.success ||
    scope.data.providerId !== payment.providerId ||
    !finishedAt ||
    payment.state !== 'refunded' ||
    payment.kind !== 'token_pack' ||
    !('refundedAt' in payment) ||
    !(payment.refundedAt instanceof Date) ||
    !Number.isFinite(payment.refundedAt.getTime())
  )
    return false;
  const cutoff = Date.parse(snapshot.asOf),
    now = Date.now();
  if (
    cutoff > now ||
    now - cutoff > 900000 ||
    payment.refundedAt.getTime() > cutoff ||
    payment.refundedAt < finishedAt ||
    payment.refundedAt < payment.receipt.paidAt
  )
    return false;
  const amount = String(payment.receipt.amountCents);
  const report = reconcileSettlementEvidence({
    ...snapshot,
    payments: [
      {
        id: payment.nativePaymentId,
        scope: scope.data,
        reference: payment.receipt.reference,
        amountMinor: amount,
        currency: payment.receipt.currency.toUpperCase(),
        recordedRefundMinor: amount,
        status: 'refunded',
        createdAt: payment.receipt.paidAt.toISOString(),
      },
    ],
  });
  return report.payments[0]?.state === 'matched_returned';
}

/** The reservation commits before transport. Any interruption after it needs operator review. */
export async function reviewAndSubmitPackRefund(
  db: DrizzleDB,
  id: string,
  source: PackRefundSource,
  rawSnapshot: unknown,
  submit: PackRefundTransport
) {
  const parsed = snapshotSchema.safeParse(rawSnapshot);
  if (!parsed.success || !/^[a-f0-9]{64}$/.test(id)) return 'held';
  const snapshot = parsed.data;
  const claim = await withSubmittedPackRefund(
    db,
    id,
    source,
    new Date(),
    async (tx, _, payment, delivery) => {
      if (!consistent(payment, source, snapshot, delivery.finishedAt))
        return 'held';
      const [created] = await tx
        .insert(reviews)
        .values({
          transactionId: id,
          state: 'uncertain',
          reservedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning({ id: reviews.transactionId });
      return created ? 'reserved' : 'existing';
    }
  );
  if (claim !== 'reserved') return claim ?? 'held';
  const reserved = and(
    eq(reviews.transactionId, id),
    eq(reviews.state, 'uncertain')
  );
  try {
    const result = await withSubmittedPackRefund(
      db,
      id,
      source,
      new Date(),
      async (tx, prepared, payment, delivery) => {
        const [row] = await tx
          .select()
          .from(reviews)
          .where(reserved)
          .limit(1)
          .for('update');
        if (!row || !consistent(payment, source, snapshot, delivery.finishedAt))
          return null;
        const remaining = Math.min(
          5000,
          delivery.expiresAt.getTime() - Date.now(),
          Number(prepared.measurementPayload.events[0]?.params.session_id) *
            1000 +
            86400000 -
            Date.now()
        );
        if (!Number.isFinite(remaining) || remaining <= 0) return null;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const outcome = await Promise.race([
            submit(
              {
                measurementId: prepared.measurementId,
                payload: {
                  client_id: prepared.measurementPayload.client_id,
                  consent: {
                    ad_user_data: 'DENIED',
                    ad_personalization: 'DENIED',
                  },
                  events: [
                    { name: 'refund', params: prepared.browserEvent.ecommerce },
                  ],
                },
              },
              controller.signal
            ),
            new Promise<'uncertain'>((resolve) => {
              timer = setTimeout(() => {
                controller.abort();
                resolve('uncertain');
              }, remaining);
            }),
          ]);
          if (outcome !== 'submitted' && outcome !== 'rejected')
            return 'uncertain';
          await tx
            .update(reviews)
            .set({ state: outcome, finishedAt: new Date() })
            .where(reserved);
          return outcome;
        } finally {
          clearTimeout(timer);
        }
      }
    );
    if (result) return result;
    await db
      .update(reviews)
      .set({ state: 'cancelled', finishedAt: new Date() })
      .where(reserved);
    return 'cancelled';
  } catch {
    return 'uncertain';
  }
}
