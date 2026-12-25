import { readNumericSnapshotCheckpoint } from '../migration/snapshot-checkpoint';
import { expect, it } from 'vitest';

const namespace = '11111111-1111-4111-8111-111111111111',
  fingerprint = 'a'.repeat(64);
const expected = {
  namespace,
  maximumId: '100',
  sourceCount: 3,
  fingerprint,
  maxRecords: 10,
};
const row = {
  namespace,
  maximum_id: '100',
  source_count: '3',
  source_digest: fingerprint,
  last_id: '0',
  processed: '0',
  completed: false,
};
it('accepts initial, resumable and fully staged checkpoints including completion-marker recovery', () => {
  expect(readNumericSnapshotCheckpoint(row, expected)).toEqual({
    cursor: '0',
    processed: 0,
    completed: false,
  });
  expect(
    readNumericSnapshotCheckpoint(
      { ...row, last_id: '50', processed: 1 },
      expected
    )
  ).toEqual({ cursor: '50', processed: 1, completed: false });
  for (const completed of [false, true])
    expect(
      readNumericSnapshotCheckpoint(
        { ...row, last_id: '100', processed: 3, completed },
        expected
      )
    ).toEqual({ cursor: '100', processed: 3, completed });
});
it.each([
  { namespace: crypto.randomUUID() },
  { maximum_id: '101' },
  { source_count: 4 },
  { source_digest: 'b'.repeat(64) },
])('refuses another source snapshot before writes', (changed) => {
  expect(() =>
    readNumericSnapshotCheckpoint({ ...row, ...changed }, expected)
  ).toThrow('different source baseline');
});
it.each([
  { last_id: '01' },
  { last_id: '50', processed: 0 },
  { last_id: '0', processed: 1 },
  { last_id: '100', processed: 2 },
  { last_id: '50', processed: 3 },
  { last_id: '101', processed: 3 },
  { last_id: '1', processed: 2 },
  { completed: true },
  { processed: '9007199254740993' },
  { processed: -1 },
  { source_digest: 'not a hash' },
  { unexpected: 'synthetic extra' },
])('rejects invalid or inconsistent prefix metadata', (changed) => {
  expect(() =>
    readNumericSnapshotCheckpoint({ ...row, ...changed }, expected)
  ).toThrow(TypeError);
});
it('preserves large numeric cursor strings without floating point conversion', () => {
  const maximumId = '18446744073709551615';
  expect(
    readNumericSnapshotCheckpoint(
      {
        ...row,
        maximum_id: maximumId,
        last_id: maximumId,
        processed: 3,
        completed: true,
      },
      { ...expected, maximumId }
    ).cursor
  ).toBe(maximumId);
});
it('supports an empty source and rejects impossible or oversized baselines', () => {
  expect(
    readNumericSnapshotCheckpoint(
      {
        ...row,
        maximum_id: '0',
        source_count: 0,
        last_id: '0',
        processed: 0,
        completed: true,
      },
      { ...expected, maximumId: '0', sourceCount: 0 }
    )
  ).toEqual({ cursor: '0', processed: 0, completed: true });
  expect(() =>
    readNumericSnapshotCheckpoint(row, { ...expected, maxRecords: 2 })
  ).toThrow(TypeError);
  expect(() =>
    readNumericSnapshotCheckpoint(row, { ...expected, maximumId: '0' })
  ).toThrow(TypeError);
});

it('accepts lossless driver bigint counters and rejects unsafe floating-point IDs', () => {
  expect(
    readNumericSnapshotCheckpoint(
      {
        ...row,
        maximum_id: BigInt(100),
        last_id: BigInt(100),
        processed: BigInt(3),
        source_count: BigInt(3),
        completed: true,
      },
      expected
    )
  ).toEqual({ cursor: '100', processed: 3, completed: true });
  expect(() =>
    readNumericSnapshotCheckpoint(
      { ...row, last_id: Number.MAX_SAFE_INTEGER + 1 },
      expected
    )
  ).toThrow(TypeError);
});
