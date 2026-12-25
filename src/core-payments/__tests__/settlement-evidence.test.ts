import {
  reconcileSettlementEvidence,
  settlementTimestampSchema,
} from '../lib/settlement-evidence';
import { expect, it } from 'vitest';

function fixture() {
  const scope = {
    providerId: 'synthetic',
    merchantAccount: 'merchant-a',
    environment: 'live' as const,
    referenceKind: 'payment',
  };
  return {
    asOf: '2026-10-01T00:00:00.000001Z',
    payments: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        scope,
        reference: 'opaque-001',
        amountMinor: '1000',
        currency: 'USD',
        recordedRefundMinor: '0',
        status: 'settled' as
          'settled' | 'pending' | 'failed' | 'refunded' | 'unknown',
        createdAt: '2026-09-01T00:00:00Z',
      },
    ],
    external: [
      {
        id: 'external-001',
        scope,
        reference: 'opaque-001',
        amountMinor: '1000',
        currency: 'USD',
        state: 'settled' as 'settled' | 'pending' | 'failed' | 'unknown',
        refundedMinor: '0' as string | null,
        refundCoverage: 'complete_as_of' as
          'complete_as_of' | 'partial' | 'unknown',
        dispute: 'none_reported' as
          'none_reported' | 'open' | 'lost' | 'won' | 'unknown',
        evidenceAsOf: '2026-10-01T00:00:00.000001Z',
        settledAt: '2026-09-01T00:00:01Z' as string | null,
      },
    ],
  };
}
function rows() {
  const f = fixture(),
    payment = f.payments[0],
    external = f.external[0];
  if (!payment || !external) throw new Error('Fixture missing');
  return { f, payment, external };
}
it('matches only the supplied financial snapshot and grants no authority or side effect', () => {
  const f = fixture(),
    before = JSON.stringify(f),
    result = reconcileSettlementEvidence(f);
  expect(result.payments[0]).toMatchObject({
    state: 'matched_settled',
    reasons: [],
  });
  expect(result.summary.matchedSnapshotTotals).toEqual([
    {
      currency: 'USD',
      environment: 'live',
      grossMinor: '1000',
      refundedMinor: '0',
      netMinor: '1000',
    },
  ]);
  expect(
    Object.values(result.authority).every((value) => value === false)
  ).toBe(true);
  expect(result.writes).toBe(false);
  expect(JSON.stringify(f)).toBe(before);
});
it('detects an external refund absent from the application and excludes it from matched totals', () => {
  const { f, external } = rows();
  external.refundedMinor = '400';
  const result = reconcileSettlementEvidence(f);
  expect(result.payments[0]?.reasons).toContain('refund_mismatch');
  expect(result.summary.matchedSnapshotTotals).toEqual([]);
});
it.each(['400', '1000'])(
  'matches an exactly recorded partial or full return %s',
  (refund) => {
    const { f, payment, external } = rows();
    payment.recordedRefundMinor = refund;
    payment.status = 'refunded';
    external.refundedMinor = refund;
    expect(reconcileSettlementEvidence(f).payments[0]?.state).toBe(
      'matched_returned'
    );
  }
);
it('does not treat a missing refund amount as zero', () => {
  const { f, external } = rows();
  external.refundedMinor = null;
  expect(reconcileSettlementEvidence(f).payments[0]?.reasons).toContain(
    'missing_refund_evidence'
  );
});
it.each(['partial', 'unknown'] as const)(
  'refuses incomplete zero-refund coverage %s',
  (coverage) => {
    const { f, external } = rows();
    external.refundCoverage = coverage;
    expect(reconcileSettlementEvidence(f).payments[0]?.reasons).toContain(
      'incomplete_refund_coverage'
    );
  }
);
it.each(['open', 'lost', 'won', 'unknown'] as const)(
  'holds dispute state %s for separate review without double counting',
  (dispute) => {
    const { f, external } = rows();
    external.dispute = dispute;
    const result = reconcileSettlementEvidence(f);
    expect(result.payments[0]?.reasons).toContain('dispute_requires_review');
    expect(result.summary.matchedSnapshotTotals).toEqual([]);
  }
);
it.each([
  'providerId',
  'merchantAccount',
  'environment',
  'referenceKind',
] as const)('does not join across %s even with equal reference text', (key) => {
  const { f, external } = rows();
  external.scope = {
    ...external.scope,
    [key]: key === 'environment' ? 'test' : 'different',
  };
  const result = reconcileSettlementEvidence(f);
  expect(result.payments[0]?.reasons).toContain('no_external_record');
  expect(result.summary.unmatchedExternal).toBe(1);
});
it('preserves reference case rather than guessing normalization', () => {
  const { f, external } = rows();
  external.reference = 'OPAQUE-001';
  expect(reconcileSettlementEvidence(f).summary.needsReview).toBe(1);
});
it('holds ambiguous local references and never assigns one external settlement twice', () => {
  const { f, payment } = rows();
  f.payments.push({ ...payment, id: '00000000-0000-4000-8000-000000000002' });
  const result = reconcileSettlementEvidence(f);
  expect(
    result.payments.every((row) =>
      row.reasons.includes('duplicate_local_reference')
    )
  ).toBe(true);
  expect(result.external[0]).toMatchObject({
    state: 'ambiguous',
    localMatches: 2,
    paymentId: null,
  });
  expect(result.summary.matchedSnapshotTotals).toEqual([]);
});
it('holds duplicate external references instead of summing overlapping exports', () => {
  const { f, external } = rows();
  f.external.push({ ...external, id: 'external-002' });
  const result = reconcileSettlementEvidence(f);
  expect(result.payments[0]).toMatchObject({
    externalRecordId: null,
    externalMatches: 2,
    reasons: ['duplicate_external_reference'],
  });
  expect(result.summary.ambiguousExternal).toBe(2);
});
it('rejects duplicate external identity rather than silently dropping a conflicting record', () => {
  const { f, external } = rows();
  f.external.push({ ...external, reference: 'different' });
  expect(() => reconcileSettlementEvidence(f)).toThrow(
    'Duplicate settlement evidence identity'
  );
});
it('rejects duplicate native payment identity', () => {
  const { f, payment } = rows();
  f.payments.push({ ...payment, reference: 'different' });
  expect(() => reconcileSettlementEvidence(f)).toThrow(
    'Duplicate settlement evidence identity'
  );
});
it('keeps currencies separate and sums beyond Number.MAX_SAFE_INTEGER exactly', () => {
  const { f, payment, external } = rows();
  payment.amountMinor = '9007199254740993';
  external.amountMinor = payment.amountMinor;
  f.payments.push({
    ...payment,
    id: '00000000-0000-4000-8000-000000000002',
    reference: 'opaque-002',
  });
  f.external.push({ ...external, id: 'external-002', reference: 'opaque-002' });
  expect(
    reconcileSettlementEvidence(f).summary.matchedSnapshotTotals[0]?.grossMinor
  ).toBe('18014398509481986');
});
it.each(['amount', 'currency'] as const)(
  'holds %s mismatches without conversion',
  (kind) => {
    const { f, external } = rows();
    if (kind === 'amount') external.amountMinor = '1001';
    else external.currency = 'EUR';
    expect(reconcileSettlementEvidence(f).payments[0]?.reasons).toContain(
      kind + '_mismatch'
    );
  }
);
it('distinguishes unknown external absence from failed payment evidence', () => {
  const f = fixture();
  f.external = [];
  expect(reconcileSettlementEvidence(f).payments[0]).toMatchObject({
    state: 'needs_review',
    reasons: ['no_external_record'],
  });
});
it.each(['pending', 'failed'] as const)(
  'can match a non-settled attempt as %s without adding paid totals',
  (state) => {
    const { f, payment, external } = rows();
    payment.status = state;
    external.state = state;
    external.settledAt = null;
    const result = reconcileSettlementEvidence(f);
    expect(result.payments[0]?.state).toBe('matched_unsettled');
    expect(result.summary.matchedSnapshotTotals).toEqual([]);
  }
);
it('holds an unknown external outcome', () => {
  const { f, external } = rows();
  external.state = 'unknown';
  expect(reconcileSettlementEvidence(f).payments[0]?.reasons).toContain(
    'external_state_unknown'
  );
});
it('requires an actual settlement instant for settled evidence', () => {
  const { f, external } = rows();
  external.settledAt = null;
  expect(reconcileSettlementEvidence(f).payments[0]?.reasons).toContain(
    'missing_settlement_time'
  );
});
it.each(['stale', 'future'] as const)(
  'compares %s evidence at microsecond precision',
  (kind) => {
    const { f, external } = rows();
    external.evidenceAsOf =
      kind === 'stale'
        ? '2026-10-01T00:00:00.000000Z'
        : '2026-10-01T00:00:00.000002Z';
    expect(reconcileSettlementEvidence(f).payments[0]?.reasons).toContain(
      kind + '_evidence'
    );
  }
);
it('refuses an external settlement after the cutoff by one microsecond', () => {
  const { f, external } = rows();
  external.settledAt = '2026-10-01T00:00:00.000002Z';
  expect(reconcileSettlementEvidence(f).payments[0]?.reasons).toContain(
    'settlement_after_cutoff'
  );
});
it('holds settlements preceding source payment creation', () => {
  const { f, external } = rows();
  external.settledAt = '2026-08-31T23:59:59Z';
  expect(reconcileSettlementEvidence(f).payments[0]?.reasons).toContain(
    'settlement_precedes_payment'
  );
});
it.each([
  '2026-02-30T00:00:00Z',
  '2026-01-01T00:00:00+01:00',
  '2026-01-01T00:00:00.1234567Z',
])('rejects unsupported timestamp %s', (value) => {
  expect(settlementTimestampSchema.safeParse(value).success).toBe(false);
});
it('holds refunds above gross instead of clamping them', () => {
  const { f, payment, external } = rows();
  payment.recordedRefundMinor = '1001';
  external.refundedMinor = '1001';
  expect(reconcileSettlementEvidence(f).payments[0]?.reasons).toEqual([
    'local_refund_exceeds_amount',
    'external_refund_exceeds_amount',
  ]);
});
it('reports missing scope and reference without choosing a merchant', () => {
  const f = fixture();
  const payment = { ...f.payments[0], scope: null, reference: null };
  expect(
    reconcileSettlementEvidence({ ...f, payments: [payment] }).payments[0]
      ?.reasons
  ).toEqual(['missing_scope_mapping', 'missing_reference']);
});
it('rejects unexpected raw gateway fields before analysis', () => {
  const { f, external } = rows();
  expect(() =>
    reconcileSettlementEvidence({
      ...f,
      external: [{ ...external, rawRequest: 'DO_NOT_IMPORT' }],
    })
  ).toThrow('Settlement evidence shape or bounds are invalid');
});
it('does not expand ambiguous groups into a quadratic list of cross-matches', () => {
  const { f, payment, external } = rows();
  const count = 5000;
  const result = reconcileSettlementEvidence({
    ...f,
    payments: Array.from({ length: count }, (_, i) => ({
      ...payment,
      id: '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0'),
    })),
    external: Array.from({ length: count }, (_, i) => ({
      ...external,
      id: 'external-' + i,
    })),
  });
  expect(result.summary.needsReview).toBe(count);
  expect(result.summary.ambiguousExternal).toBe(count);
  expect(result.payments[0]?.externalMatches).toBe(count);
});

it('holds an unknown source timestamp instead of silently assuming a timezone', () => {
  const { f, payment } = rows();
  expect(
    reconcileSettlementEvidence({
      ...f,
      payments: [{ ...payment, createdAt: null }],
    }).payments[0]?.reasons
  ).toContain('missing_payment_time');
});
it('does not automatically join an invoice alias to a payment reference', () => {
  const { f, external } = rows();
  expect(
    reconcileSettlementEvidence({
      ...f,
      external: [
        {
          ...external,
          reference: 'canonical-payment',
          relatedReferences: [
            { kind: 'invoice', reference: external.reference },
          ],
        },
      ],
    }).payments[0]?.reasons
  ).toContain('no_external_record');
});

it('holds a matching pending attempt created after the cutoff by one microsecond', () => {
  const { f, payment, external } = rows();
  payment.status = 'pending';
  payment.createdAt = '2026-10-01T00:00:00.000002Z';
  external.state = 'pending';
  external.settledAt = null;
  const result = reconcileSettlementEvidence(f);
  expect(result.payments[0]?.state).toBe('needs_review');
  expect(result.payments[0]?.reasons).toContain('payment_after_cutoff');
});

it('separates refund differences by direction, currency and environment without clearing holds or exposing identities', () => {
  const { f, payment, external } = rows();
  const inputs = [
    ['live', 'USD', '0', '9007199254740993'],
    ['live', 'USD', '7', '11'],
    ['live', 'USD', '30', '10'],
    ['test', 'USD', '0', '100'],
    ['live', 'EUR', '0', '1'],
  ] as const;
  const report = reconcileSettlementEvidence({
    ...f,
    payments: inputs.map(([environment, currency, recordedRefundMinor], i) => ({
      ...payment,
      id: payment.id.slice(0, -1) + i,
      reference: 'item-' + i,
      scope: { ...payment.scope, environment },
      currency,
      amountMinor: '9007199254740993',
      recordedRefundMinor,
    })),
    external: inputs.map(([environment, currency, , refundedMinor], i) => ({
      ...external,
      id: 'record-' + i,
      reference: 'item-' + i,
      scope: { ...external.scope, environment },
      currency,
      amountMinor: '9007199254740993',
      refundedMinor,
    })),
  });
  expect(report.summary.refundDifferences).toEqual([
    {
      environment: 'live',
      currency: 'EUR',
      higher: 'external',
      payments: 1,
      differenceMinor: '1',
    },
    {
      environment: 'live',
      currency: 'USD',
      higher: 'external',
      payments: 2,
      differenceMinor: '9007199254740997',
    },
    {
      environment: 'live',
      currency: 'USD',
      higher: 'local',
      payments: 1,
      differenceMinor: '20',
    },
    {
      environment: 'test',
      currency: 'USD',
      higher: 'external',
      payments: 1,
      differenceMinor: '100',
    },
  ]);
  expect(report.summary.excludedRefundMismatches).toBe(0);
  expect(report.summary.needsReview).toBe(inputs.length);
  expect(report.summary.matchedSnapshotTotals).toEqual([]);
  expect(JSON.stringify(report.summary)).not.toContain('merchant-a');
});
it('excludes disputed, stale, incomplete, duplicate, inconsistent and unavailable refund observations', () => {
  const { f, payment, external } = rows();
  external.refundedMinor = '500';
  for (const other of [
    { dispute: 'open' },
    { refundCoverage: 'partial' },
    { evidenceAsOf: '2026-10-01T00:00:00Z' },
    { currency: 'EUR' },
    { amountMinor: '1010' },
    { refundedMinor: '1001' },
    { state: 'failed' },
    { settledAt: null },
  ]) {
    const { summary } = reconcileSettlementEvidence({
      ...f,
      external: [{ ...external, ...other }],
    });
    expect(summary.refundDifferences).toEqual([]);
    expect(summary.excludedRefundMismatches).toBe(1);
  }
  const duplicate = reconcileSettlementEvidence({
    ...f,
    payments: [payment, { ...payment, id: payment.id.slice(0, -1) + '2' }],
  });
  expect(duplicate.summary.refundDifferences).toEqual([]);
  expect(duplicate.summary.excludedRefundMismatches).toBe(2);
  for (const values of [
    [],
    [external, { ...external, id: 'dup' }],
    [{ ...external, refundedMinor: null }],
  ]) {
    const { summary } = reconcileSettlementEvidence({ ...f, external: values });
    expect(summary.refundDifferences).toEqual([]);
    expect(summary.excludedRefundMismatches).toBe(0);
  }
});
it('keeps test charges separate from live matched money even in the same currency', () => {
  const { f, payment, external } = rows();
  const scope = { ...payment.scope, environment: 'test' };
  const { summary } = reconcileSettlementEvidence({
    ...f,
    payments: [
      payment,
      { ...payment, id: payment.id.slice(0, -1) + '2', scope },
    ],
    external: [external, { ...external, scope }],
  });
  expect(summary.matchedSnapshotTotals).toMatchObject([
    { environment: 'live', grossMinor: '1000' },
    { environment: 'test', grossMinor: '1000' },
  ]);
});

it('reports off-app observations even with no local transactions, without implying amounts or resolving duplicates', () => {
  const { f, external } = rows();
  f.payments = [];
  external.refundedMinor = '320';
  external.dispute = 'open';
  f.external.push(
    {
      ...external,
      id: 'copy',
      evidenceAsOf: '2026-10-01T00:00:00Z',
      refundCoverage: 'partial',
      dispute: 'won',
    },
    {
      ...external,
      id: 'third',
      reference: 'unlinked',
      refundedMinor: null,
      refundCoverage: 'unknown',
      dispute: 'unknown',
      evidenceAsOf: '2026-10-01T00:00:00.000002Z',
    }
  );
  const report = reconcileSettlementEvidence(f);
  expect(report.summary.unresolvedExternal).toEqual([
    {
      environment: 'live',
      state: 'unmatched',
      records: 3,
      reportedRefunds: 2,
      missingRefundAmounts: 1,
      incompleteRefundCoverage: 2,
      reportedDisputes: 2,
      unknownDisputes: 1,
      stale: 1,
      future: 1,
      repeatedReferences: 2,
    },
  ]);
  expect(report.summary.matchedSnapshotTotals).toEqual([]);
  expect(report.summary.refundDifferences).toEqual([]);
  expect(JSON.stringify(report.summary)).not.toMatch(
    /320|opaque-001|merchant-a|external-001/
  );
  expect(report.authority.refundAuthorized).toBe(false);
});
it('separates unmatched test rows, ambiguous rows and single held matches, excluding resolved rows', () => {
  const { f, external } = rows();
  expect(reconcileSettlementEvidence(f).summary.unresolvedExternal).toEqual([]);
  external.dispute = 'lost';
  const observations = {
    ...f,
    external: [
      ...f.external,
      {
        ...external,
        id: 'unknown',
        scope: { ...external.scope, environment: 'test' },
        refundedMinor: '1000',
      },
    ],
  };
  expect(
    reconcileSettlementEvidence(observations).summary.unresolvedExternal
  ).toMatchObject([
    {
      environment: 'live',
      state: 'referenced_for_review',
      records: 1,
      reportedDisputes: 1,
      reportedRefunds: 0,
    },
    {
      environment: 'test',
      state: 'unmatched',
      records: 1,
      reportedDisputes: 1,
      reportedRefunds: 1,
    },
  ]);
  observations.external.push({ ...external, id: 'another' });
  expect(
    reconcileSettlementEvidence(observations).summary.unresolvedExternal
  ).toMatchObject([
    {
      environment: 'live',
      state: 'ambiguous',
      records: 2,
      repeatedReferences: 2,
    },
    {
      environment: 'test',
      state: 'unmatched',
      records: 1,
      repeatedReferences: 0,
    },
  ]);
});

it.each(['primary', 'related'] as const)(
  'holds both sides of a shared %s invoice reference, even for an unmatched refund',
  (kind) => {
    const { f, payment, external } = rows();
    const invoice = { kind: 'invoice', reference: 'invoice-one' };
    const first = { ...external, relatedReferences: [invoice] };
    const second = {
      ...external,
      id: 'two',
      reference: kind === 'primary' ? invoice.reference : 'payment-two',
      scope: {
        ...external.scope,
        referenceKind: kind === 'primary' ? invoice.kind : 'payment',
      },
      relatedReferences: kind === 'primary' ? [] : [invoice],
    };
    const buyer = {
      ...payment,
      id: '00000000-0000-4000-8000-000000000002',
      scope: second.scope,
      reference: second.reference,
    };
    const report = reconcileSettlementEvidence({
      ...f,
      external: [first, second],
      payments: [payment, buyer],
    });
    expect(report.summary.needsReview).toBe(2);
    expect(report.summary.matchedSnapshotTotals).toEqual([]);
    expect(report.summary.reasons.overlapping_external_reference).toBe(2);
    expect(report.summary.ambiguousExternal).toBe(2);
    const partial = reconcileSettlementEvidence({
      ...f,
      external: [first, { ...second, refundedMinor: '100' }],
    });
    expect(partial.summary.needsReview).toBe(1);
    expect(partial.summary.unmatchedExternal).toBe(1);
    expect(partial.summary.unresolvedExternal).toContainEqual(
      expect.objectContaining({ state: 'unmatched', reportedRefunds: 1 })
    );
    expect(partial.summary.matchedSnapshotTotals).toEqual([]);
  }
);
it('does not confuse self references, unrelated kinds, other merchants or test data with another live charge', () => {
  const { f, external } = rows();
  const invoice = { kind: 'invoice', reference: 'same' };
  const first = {
    ...external,
    relatedReferences: [
      invoice,
      invoice,
      { kind: 'payment', reference: external.reference },
    ],
  };
  const result = reconcileSettlementEvidence({
    ...f,
    external: [
      first,
      { ...first, id: 'two', scope: { ...first.scope, environment: 'test' } },
      {
        ...first,
        id: 'three',
        scope: { ...first.scope, merchantAccount: 'elsewhere' },
      },
      { ...external, id: 'four', reference: 'same' },
    ],
  });
  expect(result.summary.matchedSettled).toBe(1);
  expect(result.summary.matchedSnapshotTotals).toHaveLength(1);
});
