import { describe, expect, it } from 'vitest';

import {
  finiteAccessInstant,
  finiteAccessIsCurrent,
  finiteAccessProposal,
} from '@/core-subscriptions/lib/finite-access-contract';

const base = {
  state: 'enabled',
  validFrom: '2030-06-15 12:00:00.000001',
  validUntil: '2030-06-16 12:00:00.123456',
  reviewAfter: null,
  observedAt: '2030-06-15 12:00:00.000000',
};
const now = '2030-06-15 12:00:00.000001';
describe('finite feature-only access boundaries', () => {
  it.each([
    ['inclusive start', {}, now, true],
    ['one microsecond before start', {}, base.observedAt, false],
    ['exclusive end', {}, base.validUntil, false],
    ['one microsecond before end', {}, '2030-06-16 12:00:00.123455', true],
    ['disabled staging', { state: 'staged' }, now, false],
    ['revocation', { state: 'revoked' }, now, false],
    ['supersession', { state: 'superseded' }, now, false],
    [
      'next collection cutoff',
      { reviewAfter: '2030-06-15 13:00:00.000001' },
      '2030-06-15 13:00:00.000001',
      false,
    ],
    [
      'one microsecond before review',
      { reviewAfter: '2030-06-15 13:00:00.000001' },
      '2030-06-15 13:00:00.000000',
      true,
    ],
    [
      'future observation',
      { observedAt: '2030-06-15 13:00:00.000000' },
      now,
      false,
    ],
  ] as const)('%s', (_label, changes, instant, expected) => {
    expect(finiteAccessIsCurrent({ ...base, ...changes }, instant)).toBe(
      expected
    );
  });
  it.each([
    { validUntil: base.validFrom },
    { validUntil: base.observedAt },
    { reviewAfter: base.validFrom },
    { reviewAfter: '2030-06-17 12:00:00.000000' },
    { observedAt: base.validUntil },
    { state: 'active' },
    { state: 'enabled', observedAt: '2030-02-30 00:00:00.000000' },
  ])('refuses malformed persisted evidence %j', (changes) => {
    expect(() => finiteAccessIsCurrent({ ...base, ...changes }, now)).toThrow(
      /reviewed ownership/
    );
  });
});
it.each([
  '2030-02-30 00:00:00.000000',
  '2030-06-15T12:00:00.000001Z',
  '2030-06-15 12:00:00.000',
  '2030-06-15 25:00:00.000000',
  '2030-06-15 12:00:00.000001+01:00',
])('rejects ambiguous or invalid timestamp %s', (value) => {
  expect(finiteAccessInstant.safeParse(value).success).toBe(false);
});
it('preserves exact six-place UTC timestamps and rejects unreviewed extra fields', () => {
  const proposal = {
    id: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
    sourceKey: 'synthetic-access',
    planId: 'pro',
    validFrom: base.validFrom,
    validUntil: base.validUntil,
    observedAt: base.observedAt,
    reviewAfter: null,
    evidenceSha256: 'a'.repeat(64),
  };
  expect(finiteAccessProposal.parse(proposal)).toEqual(proposal);
  expect(
    finiteAccessProposal.safeParse({ ...proposal, paidPeriodVerified: true })
      .success
  ).toBe(false);
  expect(
    finiteAccessProposal.safeParse({ ...proposal, userId: '1' }).success
  ).toBe(false);
  expect(
    finiteAccessProposal.safeParse({
      ...proposal,
      evidenceSha256: 'A'.repeat(64),
    }).success
  ).toBe(false);
});
