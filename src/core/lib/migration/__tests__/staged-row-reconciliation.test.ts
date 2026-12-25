import {
  reconcileStagedRow,
  stagedSnapshotDigest,
} from '../staged-row-reconciliation';
import { expect, it } from 'vitest';

const row = {
    id: 'synthetic',
    owner: 'owner',
    created: '2020-01-01 00:00:00.123456',
    content: 'before',
  },
  immutable = ['id', 'owner', 'created'];
it('fingerprints canonical bounded JSON while preserving array order and value types', () => {
  expect(
    stagedSnapshotDigest({ b: [2, 1], a: { y: null, x: '9007199254740993' } })
  ).toBe(
    stagedSnapshotDigest({ a: { x: '9007199254740993', y: null }, b: [2, 1] })
  );
  expect(stagedSnapshotDigest([1, 2])).not.toBe(stagedSnapshotDigest([2, 1]));
  expect(stagedSnapshotDigest({ id: '1' })).not.toBe(
    stagedSnapshotDigest({ id: 1 })
  );
  for (const value of [{ undefined }, { number: NaN }, BigInt(1)])
    expect(() => stagedSnapshotDigest(value)).toThrow();
  expect(() => stagedSnapshotDigest({ content: 'bounded' }, 1)).toThrow();
});
it('distinguishes new inserts, unchanged staging and source updates without mutating rows', () => {
  expect(
    reconcileStagedRow({ before: null, actual: null, after: row, immutable })
  ).toEqual({ action: 'insert' });
  expect(
    reconcileStagedRow({
      before: row,
      actual: { ...row },
      after: { ...row },
      immutable,
    })
  ).toEqual({ action: 'unchanged' });
  expect(
    reconcileStagedRow({
      before: row,
      actual: { ...row },
      after: { ...row, content: 'after' },
      immutable,
    })
  ).toEqual({ action: 'update' });
  expect(row.content).toBe('before');
});
it.each(['id', 'owner', 'created'])(
  'holds changed lineage %s even when native state matches',
  (field) => {
    expect(
      reconcileStagedRow({
        before: row,
        actual: row,
        after: { ...row, [field]: 'different' },
        immutable,
      })
    ).toEqual({ action: 'hold', reason: 'lineage_changed' });
  }
);
it.each([
  { before: null, actual: row, after: row, reason: 'native_collision' },
  { before: row, actual: null, after: row, reason: 'native_missing' },
  { before: row, actual: row, after: null, reason: 'source_missing' },
  {
    before: row,
    actual: { ...row, content: 'native edit' },
    after: row,
    reason: 'native_changed',
  },
  {
    before: row,
    actual: { ...row, extra: true },
    after: row,
    reason: 'native_changed',
  },
])(
  'holds missing/deleted/colliding/native-edited rows: $reason',
  ({ before, actual, after, reason }) => {
    expect(reconcileStagedRow({ before, actual, after, immutable })).toEqual({
      action: 'hold',
      reason,
    });
  }
);
it('requires explicit immutable fields and bounded complete normalized rows', () => {
  expect(() =>
    reconcileStagedRow({ before: row, actual: row, after: row, immutable: [] })
  ).toThrow();
  expect(() =>
    reconcileStagedRow({
      before: row,
      actual: row,
      after: row,
      immutable: ['id', 'id'],
    })
  ).toThrow();
  expect(() =>
    reconcileStagedRow({
      before: row,
      actual: row,
      after: { id: 'only' },
      immutable,
    })
  ).toThrow();
});
