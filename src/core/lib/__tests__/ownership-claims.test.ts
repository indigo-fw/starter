import {
  OwnershipClaimIndex,
  hasForeignOwnershipClaim,
  ownershipClaimKey,
} from '../migration/ownership-claims';
import { expect, it } from 'vitest';

const limits = { maximumAssociations: 10, maximumBytes: 8192 };
it('retains all owners while omitting raw provider subjects and preserving exact key boundaries', () => {
  const index = new OwnershipClaimIndex(limits);
  index.add(['provider', 'google', 'sensitive-subject'], 'owner-a');
  index.add(['provider', 'google', 'sensitive-subject'], 'owner-b');
  index.add(['provider', 'google', 'sensitive-subject'], 'owner-a');
  const result = index.finish();
  expect(result).toMatchObject({ claims: 1, associations: 2 });
  expect(JSON.stringify(result)).not.toContain('sensitive-subject');
  expect(
    hasForeignOwnershipClaim(
      result,
      ['provider', 'google', 'sensitive-subject'],
      'owner-a'
    )
  ).toBe(true);
  expect(
    hasForeignOwnershipClaim(
      result,
      ['provider', 'google', 'SENSITIVE-SUBJECT'],
      'owner-a'
    )
  ).toBe(false);
  expect(ownershipClaimKey(['a', 'b:c'])).not.toBe(
    ownershipClaimKey(['a:b', 'c'])
  );
});
it('does not treat an absent claim as proof and preserves same-owner claims', () => {
  const index = new OwnershipClaimIndex(limits);
  index.add(['account-id', '__proto__'], 'owner-a');
  const result = index.finish();
  expect(
    hasForeignOwnershipClaim(result, ['account-id', '__proto__'], 'owner-a')
  ).toBe(false);
  expect(hasForeignOwnershipClaim(result, ['missing'], 'owner-a')).toBe(false);
  expect(
    hasForeignOwnershipClaim(result, ['account-id', '__proto__'], 'owner-b')
  ).toBe(true);
});
it('freezes the complete result, seals accumulation and produces order-independent evidence', () => {
  const first = new OwnershipClaimIndex(limits),
    second = new OwnershipClaimIndex(limits);
  first.add(['id', '2'], 'b');
  first.add(['id', '1'], 'a');
  second.add(['id', '1'], 'a');
  second.add(['id', '2'], 'b');
  const result = first.finish(),
    owners = Object.values(result.entries)[0];
  expect(result).toEqual(second.finish());
  expect(first.finish()).toBe(result);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.entries)).toBe(true);
  expect(Object.isFrozen(owners)).toBe(true);
  expect(() => first.add(['id', '3'], 'c')).toThrow('sealed');
  expect(first.finish()).toBe(result);
});
it.each(['count', 'bytes'] as const)(
  'poisons and discards an overflowing %s index',
  (kind) => {
    const index = new OwnershipClaimIndex({
      maximumAssociations: kind === 'count' ? 1 : 10,
      maximumBytes: kind === 'bytes' ? 140 : 8192,
    });
    index.add(['id', '1'], 'a');
    expect(() => index.add(['id', '2'], 'b')).toThrow('bounds');
    expect(() => index.finish()).toThrow('bounds');
    expect(() => index.add(['id', '1'], 'a')).toThrow('bounds');
  }
);
it('does not let later caller configuration edits expand the captured budget', () => {
  const options = { ...limits, maximumAssociations: 1 },
    index = new OwnershipClaimIndex(options);
  index.add(['id', '1'], 'owner');
  options.maximumAssociations = 10;
  expect(() => index.add(['id', '2'], 'owner')).toThrow('bounds');
});
it.each(['', 'x'.repeat(513)])(
  'poisons malformed owners without exposing them',
  (owner) => {
    const index = new OwnershipClaimIndex(limits);
    expect(() => index.add(['sensitive-key'], owner)).toThrow('bounds');
    expect(() => index.finish()).toThrow('bounds');
  }
);
it.each(
  [
    [],
    Array.from({ length: 9 }, () => 'key'),
    ['x'.repeat(2 * 1024 * 1024)],
  ].map((parts) => ({ parts }))
)('rejects malformed or oversized composite keys', ({ parts }) => {
  const index = new OwnershipClaimIndex(limits);
  expect(() => index.add(parts, 'owner')).toThrow('bounds');
  expect(() => index.finish()).toThrow('bounds');
});
it.each([
  { maximumAssociations: 0, maximumBytes: 100 },
  { maximumAssociations: 2_000_001, maximumBytes: 100 },
  { maximumAssociations: 10, maximumBytes: 0 },
  { maximumAssociations: 10, maximumBytes: 512 * 1024 * 1024 + 1 },
  { maximumAssociations: 0.5, maximumBytes: 100 },
])('requires finite explicit limits %j', (options) => {
  expect(() => new OwnershipClaimIndex(options)).toThrow('bounds');
});
