import { TRPCError } from '@trpc/server';
import { z } from 'zod';

const opaque = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine(
      (value) => value === value.trim() && !/[\x00-\x1f\x7f]/.test(value)
    );
export const settlementTimestampSchema = z
  .string()
  .min(20)
  .max(27)
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/)
  .refine((value) => {
    const base = value.slice(0, 19),
      date = new Date(base + 'Z');
    return (
      Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 19) === base
    );
  });
export const settlementScopeSchema = z
  .object({
    providerId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,49}$/),
    merchantAccount: opaque(100),
    environment: z.enum(['live', 'test']),
    referenceKind: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,49}$/),
  })
  .strict();
const minor = z.string().regex(/^(0|[1-9][0-9]{0,17})$/),
  currency = z.string().regex(/^[A-Z]{3}$/);
export const localSettlementPaymentSchema = z
  .object({
    id: z.string().uuid(),
    scope: settlementScopeSchema.nullable(),
    reference: opaque(255).nullable(),
    amountMinor: minor,
    currency,
    recordedRefundMinor: minor,
    status: z.enum(['settled', 'pending', 'failed', 'refunded', 'unknown']),
    createdAt: settlementTimestampSchema.nullable(),
  })
  .strict();
export const externalSettlementRecordSchema = z
  .object({
    id: opaque(100),
    scope: settlementScopeSchema,
    reference: opaque(255),
    amountMinor: minor,
    currency,
    state: z.enum(['settled', 'pending', 'failed', 'unknown']),
    relatedReferences: z
      .array(
        z
          .object({
            kind: settlementScopeSchema.shape.referenceKind,
            reference: opaque(255),
          })
          .strict()
      )
      .max(20)
      .default([]),
    refundedMinor: minor.nullable(),
    refundCoverage: z.enum(['complete_as_of', 'partial', 'unknown']),
    dispute: z.enum(['none_reported', 'open', 'lost', 'won', 'unknown']),
    evidenceAsOf: settlementTimestampSchema,
    settledAt: settlementTimestampSchema.nullable(),
  })
  .strict();
const evidenceSchema = z
  .object({
    asOf: settlementTimestampSchema,
    payments: z.array(localSettlementPaymentSchema).max(100000),
    external: z.array(externalSettlementRecordSchema).max(100000),
  })
  .strict();
export type SettlementScope = z.infer<typeof settlementScopeSchema>;
export type LocalSettlementPayment = z.infer<
  typeof localSettlementPaymentSchema
>;
export type ExternalSettlementRecord = z.infer<
  typeof externalSettlementRecordSchema
>;
export const settlementReviewReasons = [
  'missing_scope_mapping',
  'missing_reference',
  'duplicate_local_reference',
  'no_external_record',
  'duplicate_external_reference',
  'overlapping_external_reference',
  'currency_mismatch',
  'amount_mismatch',
  'local_refund_exceeds_amount',
  'external_refund_exceeds_amount',
  'missing_refund_evidence',
  'incomplete_refund_coverage',
  'refund_mismatch',
  'dispute_requires_review',
  'external_state_unknown',
  'status_mismatch',
  'missing_settlement_time',
  'missing_payment_time',
  'payment_after_cutoff',
  'settlement_precedes_payment',
  'settlement_after_cutoff',
  'stale_evidence',
  'future_evidence',
] as const;
type Reason = (typeof settlementReviewReasons)[number];
type State =
  'matched_settled' | 'matched_returned' | 'matched_unsettled' | 'needs_review';
export interface SettlementPaymentResult {
  paymentId: string;
  state: State;
  reasons: Reason[];
  externalRecordId: string | null;
  externalMatches: number;
}
export function settlementScopeKey(scope: SettlementScope) {
  return JSON.stringify([
    scope.providerId,
    scope.merchantAccount,
    scope.environment,
    scope.referenceKind,
  ]);
}
const referenceKey = (scope: SettlementScope, reference: string) =>
  JSON.stringify([settlementScopeKey(scope), reference]);
const timeKey = (value: string) => {
  const [base, fraction] = value.slice(0, -1).split('.');
  return base + '.' + (fraction ?? '').padEnd(6, '0');
};
function refuse(message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}
function group<T>(items: T[], key: (item: T) => string | null) {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    if (id === null) continue;
    const bucket = result.get(id) ?? [];
    bucket.push(item);
    result.set(id, bucket);
  }
  return result;
}

// A processor may list an invoice as its own record or as a related
// reference on one or more payments. Links can signal ambiguity but must
// never create a match. Keep direct duplicates under their existing reason.
export function overlappingSettlementRecords(
  rows: readonly ExternalSettlementRecord[]
) {
  const overlap = new Set<ExternalSettlementRecord>();
  const first = new Map<string, Map<string, ExternalSettlementRecord>>();
  function observe(
    row: ExternalSettlementRecord,
    kind: string,
    reference: string
  ) {
    const key = settlementScopeKey({ ...row.scope, referenceKind: kind });
    let claims = first.get(key);
    if (!claims) {
      claims = new Map();
      first.set(key, claims);
    }
    const previous = claims.get(reference);
    if (!previous) claims.set(reference, row);
    else if (previous !== row) {
      overlap.add(previous);
      overlap.add(row);
    }
  }
  // Index only aliases. A primary-only file needs no additional index.
  for (const row of rows) {
    for (const alias of row.relatedReferences) {
      if (
        alias.kind !== row.scope.referenceKind ||
        alias.reference !== row.reference
      )
        observe(row, alias.kind, alias.reference);
    }
  }
  if (first.size)
    for (const row of rows) {
      const alias = first
        .get(settlementScopeKey(row.scope))
        ?.get(row.reference);
      if (alias && alias !== row) {
        overlap.add(alias);
        overlap.add(row);
      }
    }
  return overlap;
}

/** Compares supplied snapshots only. A match never authorizes fulfilment, refund, access or renewal. */
export function reconcileSettlementEvidence(input: unknown) {
  const parsed = evidenceSchema.safeParse(input);
  if (!parsed.success)
    refuse('Settlement evidence shape or bounds are invalid');
  const data = parsed.data,
    localIds = new Set(data.payments.map((row) => row.id)),
    externalIds = new Set(
      data.external.map((row) =>
        JSON.stringify([settlementScopeKey(row.scope), row.id])
      )
    );
  if (
    localIds.size !== data.payments.length ||
    externalIds.size !== data.external.length
  )
    refuse('Duplicate settlement evidence identity');
  const locals = group(data.payments, (row) =>
      row.scope && row.reference ? referenceKey(row.scope, row.reference) : null
    ),
    externals = group(data.external, (row) =>
      referenceKey(row.scope, row.reference)
    );
  const overlap = overlappingSettlementRecords(data.external);
  const results: SettlementPaymentResult[] = [],
    totals = new Map<
      string,
      {
        environment: SettlementScope['environment'];
        currency: string;
        gross: bigint;
        refunds: bigint;
      }
    >(),
    differences = new Map<
      string,
      {
        environment: SettlementScope['environment'];
        currency: string;
        higher: 'external' | 'local';
        payments: number;
        difference: bigint;
      }
    >();
  let excludedRefundMismatches = 0;
  for (const payment of data.payments) {
    const reasons = new Set<Reason>(),
      key =
        payment.scope && payment.reference
          ? referenceKey(payment.scope, payment.reference)
          : null,
      matches = key ? (externals.get(key) ?? []) : [];
    if (payment.createdAt && timeKey(payment.createdAt) > timeKey(data.asOf))
      reasons.add('payment_after_cutoff');
    if (!payment.scope) reasons.add('missing_scope_mapping');
    if (!payment.reference) reasons.add('missing_reference');
    if (key && (locals.get(key)?.length ?? 0) > 1)
      reasons.add('duplicate_local_reference');
    if (key && !matches.length) reasons.add('no_external_record');
    if (matches.length > 1) reasons.add('duplicate_external_reference');
    if (BigInt(payment.recordedRefundMinor) > BigInt(payment.amountMinor))
      reasons.add('local_refund_exceeds_amount');
    const external = matches.length === 1 ? matches[0] : undefined;
    if (external) {
      if (overlap.has(external)) reasons.add('overlapping_external_reference');
      if (payment.currency !== external.currency)
        reasons.add('currency_mismatch');
      if (payment.amountMinor !== external.amountMinor)
        reasons.add('amount_mismatch');
      if (external.refundedMinor === null)
        reasons.add('missing_refund_evidence');
      else {
        if (BigInt(external.refundedMinor) > BigInt(external.amountMinor))
          reasons.add('external_refund_exceeds_amount');
        if (external.refundedMinor !== payment.recordedRefundMinor)
          reasons.add('refund_mismatch');
      }
      if (external.refundCoverage !== 'complete_as_of')
        reasons.add('incomplete_refund_coverage');
      if (external.dispute !== 'none_reported')
        reasons.add('dispute_requires_review');
      if (external.state === 'unknown') reasons.add('external_state_unknown');
      const returned =
        external.refundedMinor !== null &&
        BigInt(external.refundedMinor) > BigInt(0);
      if (external.state === 'settled') {
        if (!payment.createdAt) reasons.add('missing_payment_time');
        if (
          !['settled', ...(returned ? ['refunded'] : [])].includes(
            payment.status
          )
        )
          reasons.add('status_mismatch');
        if (!external.settledAt) reasons.add('missing_settlement_time');
        else {
          if (
            payment.createdAt &&
            timeKey(external.settledAt) < timeKey(payment.createdAt)
          )
            reasons.add('settlement_precedes_payment');
          if (timeKey(external.settledAt) > timeKey(data.asOf))
            reasons.add('settlement_after_cutoff');
        }
      } else if (
        external.state !== payment.status ||
        returned ||
        external.settledAt !== null
      )
        reasons.add('status_mismatch');
      if (timeKey(external.evidenceAsOf) < timeKey(data.asOf))
        reasons.add('stale_evidence');
      if (timeKey(external.evidenceAsOf) > timeKey(data.asOf))
        reasons.add('future_evidence');
    }
    const state: State =
      reasons.size || !external
        ? 'needs_review'
        : external.state !== 'settled'
          ? 'matched_unsettled'
          : external.refundedMinor !== '0'
            ? 'matched_returned'
            : 'matched_settled';
    // A refund-only discrepancy remains held even when both snapshots are comparable.
    if (reasons.has('refund_mismatch')) {
      if (
        reasons.size === 1 &&
        external?.state === 'settled' &&
        external.refundedMinor !== null
      ) {
        const delta =
          BigInt(external.refundedMinor) - BigInt(payment.recordedRefundMinor);
        const environment = external.scope.environment,
          currency = payment.currency;
        const higher = delta > BigInt(0) ? 'external' : 'local';
        const groupKey = [environment, currency, higher].join(':');
        const bucket = differences.get(groupKey) ?? {
          environment,
          currency,
          higher,
          payments: 0,
          difference: BigInt(0),
        };
        bucket.difference += delta > BigInt(0) ? delta : -delta;
        bucket.payments++;
        differences.set(groupKey, bucket);
      } else {
        excludedRefundMismatches++;
      }
    }
    results.push({
      paymentId: payment.id,
      state,
      reasons: settlementReviewReasons.filter((reason) => reasons.has(reason)),
      externalRecordId: external?.id ?? null,
      externalMatches: matches.length,
    });
    if (
      external &&
      (state === 'matched_settled' || state === 'matched_returned')
    ) {
      const environment = external.scope.environment;
      const groupKey = environment + ':' + payment.currency;
      const bucket = totals.get(groupKey) ?? {
        currency: payment.currency,
        environment,
        gross: BigInt(0),
        refunds: BigInt(0),
      };
      bucket.gross += BigInt(external.amountMinor);
      bucket.refunds += BigInt(external.refundedMinor ?? '0');
      totals.set(groupKey, bucket);
    }
  }
  const byPayment = new Map(results.map((row) => [row.paymentId, row]));
  // Count unresolved statement rows, never monetary totals. Two providers or
  // exports can describe the same charge. An observation is not a payment.
  const unresolved = new Map<
    string,
    {
      environment: SettlementScope['environment'];
      state: 'unmatched' | 'ambiguous' | 'referenced_for_review';
      records: number;
      reportedRefunds: number;
      missingRefundAmounts: number;
      incompleteRefundCoverage: number;
      reportedDisputes: number;
      unknownDisputes: number;
      stale: number;
      future: number;
      repeatedReferences: number;
    }
  >();
  const externalResults = data.external.map((row) => {
    const key = referenceKey(row.scope, row.reference);
    const matching = locals.get(key) ?? [],
      payment = matching.length === 1 ? matching[0] : undefined,
      result = payment ? byPayment.get(payment.id) : undefined;
    const repeated = (externals.get(key)?.length ?? 0) > 1;
    const state = !matching.length
      ? 'unmatched'
      : matching.length > 1 || repeated || overlap.has(row)
        ? 'ambiguous'
        : result?.state === 'needs_review'
          ? 'referenced_for_review'
          : 'matched';
    if (state !== 'matched') {
      const environment = row.scope.environment;
      const groupKey = environment + ':' + state;
      const group = unresolved.get(groupKey) ?? {
        environment,
        state,
        records: 0,
        reportedRefunds: 0,
        missingRefundAmounts: 0,
        incompleteRefundCoverage: 0,
        reportedDisputes: 0,
        unknownDisputes: 0,
        stale: 0,
        future: 0,
        repeatedReferences: 0,
      };
      group.records++;
      if (row.refundedMinor === null) group.missingRefundAmounts++;
      else if (row.refundedMinor !== '0') group.reportedRefunds++;
      if (row.refundCoverage !== 'complete_as_of')
        group.incompleteRefundCoverage++;
      if (row.dispute === 'unknown') group.unknownDisputes++;
      else if (row.dispute !== 'none_reported') group.reportedDisputes++;
      const observed = timeKey(row.evidenceAsOf),
        cutoff = timeKey(data.asOf);
      if (observed < cutoff) group.stale++;
      if (observed > cutoff) group.future++;
      if (repeated) group.repeatedReferences++;
      unresolved.set(groupKey, group);
    }
    return {
      externalRecordId: row.id,
      scope: row.scope,
      paymentId: payment?.id ?? null,
      localMatches: matching.length,
      state,
    };
  });
  return {
    asOf: data.asOf,
    payments: results,
    external: externalResults,
    summary: {
      payments: results.length,
      externalRecords: externalResults.length,
      matchedSettled: results.filter((row) => row.state === 'matched_settled')
        .length,
      matchedReturned: results.filter((row) => row.state === 'matched_returned')
        .length,
      matchedUnsettled: results.filter(
        (row) => row.state === 'matched_unsettled'
      ).length,
      needsReview: results.filter((row) => row.state === 'needs_review').length,
      unmatchedExternal: externalResults.filter(
        (row) => row.state === 'unmatched'
      ).length,
      ambiguousExternal: externalResults.filter(
        (row) => row.state === 'ambiguous'
      ).length,
      reasons: Object.fromEntries(
        settlementReviewReasons.map((reason) => [
          reason,
          results.filter((row) => row.reasons.includes(reason)).length,
        ])
      ),
      unresolvedExternal: [...unresolved]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, row]) => row),
      excludedRefundMismatches,
      refundDifferences: [...differences]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, { difference, ...group }]) => ({
          ...group,
          differenceMinor: difference.toString(),
        })),
      matchedSnapshotTotals: [...totals]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, value]) => ({
          currency: value.currency,
          environment: value.environment,
          grossMinor: value.gross.toString(),
          refundedMinor: value.refunds.toString(),
          netMinor: (value.gross - value.refunds).toString(),
        })),
    },
    authority: {
      sourceAuthenticityVerified: false,
      paymentFulfilmentAuthorized: false,
      refundAuthorized: false,
      renewalAuthorized: false,
      paidPeriodsReconstructed: false,
    },
    writes: false,
  };
}
