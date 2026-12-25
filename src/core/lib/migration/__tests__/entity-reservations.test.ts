import {
  type EntityReservationIdentity,
  compareEntityReservations,
} from '../entity-reservations';
import { stagedSnapshotDigest } from '../staged-row-reconciliation';
import { expect, it } from 'vitest';

const row: EntityReservationIdentity = {
  namespace: 'b09a35ee-a536-44b7-b302-061af923beaa',
  entity: 'message',
  sourceKey: '101',
  nativeId: '84256113-a68b-4c0c-8ae3-386cb7bd650e',
  scopeKey: '9b891fff-4a6d-460b-8635-c14040ef8dc8',
  lineageSha256: 'a'.repeat(64),
};
const compare = (
  proposed: EntityReservationIdentity[],
  retained: EntityReservationIdentity[]
) => compareEntityReservations({ proposed, retained, maximum: 10 });
it('distinguishes a new identity, exact reservation and erased source without write authority', () => {
  expect(compare([row], []).missing).toEqual([row]);
  expect(compare([row], [row]).matching).toEqual([row]);
  expect(compare([], [row]).conflicts).toEqual([
    { nativeId: row.nativeId, reason: 'retained_source_missing' },
  ]);
});
it('retains identity, scope and birth/lineage even if current native rows vanished', () => {
  for (const change of [
    { scopeKey: row.nativeId },
    { nativeId: row.scopeKey },
    { lineageSha256: 'b'.repeat(64) },
  ])
    expect(compare([{ ...row, ...change }], [row]).conflicts).toEqual([
      { nativeId: change.nativeId ?? row.nativeId, reason: 'lineage_changed' },
    ]);
  expect(
    compare([{ ...row, sourceKey: '102' }], [row]).conflicts
  ).toContainEqual({ nativeId: row.nativeId, reason: 'native_reassigned' });
});
it('refuses duplicate keys, native aliases, malformed evidence and exceeded bounds', () => {
  for (const retained of [
    [row, row],
    [row, { ...row, sourceKey: '102' }],
  ])
    expect(() => compare([row], retained)).toThrow('Bounded unambiguous');
  expect(() =>
    compare([{ ...row, sourceKey: ' secret content ' }], [])
  ).toThrow();
  expect(() =>
    compareEntityReservations({ proposed: [row], retained: [], maximum: 0 })
  ).toThrow();
  expect(() =>
    compareEntityReservations({
      proposed: [row, { ...row, sourceKey: '102', nativeId: row.scopeKey }],
      retained: [],
      maximum: 1,
    })
  ).toThrow();
});
it('binds both sets deterministically without rewriting evidence', () => {
  const other = { ...row, sourceKey: '102', nativeId: row.scopeKey };
  expect(compare([row, other], []).digest).toBe(
    compare([other, row], []).digest
  );
  expect(compare([row], []).digest).not.toBe(compare([row], [row]).digest);
});

it('preserves the complete canonical digest for large matching, missing and held sets', () => {
  const proposed = Array.from({ length: 6000 }, (_, index) => ({
    ...row,
    sourceKey: String(index + 1),
    nativeId: '84256113-a68b-4c0c-8ae3-' + index.toString(16).padStart(12, '0'),
  }));
  const retained = proposed
    .slice(1)
    .map((item, index) =>
      index === 0 ? { ...item, lineageSha256: 'b'.repeat(64) } : item
    );
  const result = compareEntityReservations({
    proposed: [...proposed].reverse(),
    retained,
    maximum: 6000,
  });
  const key = (item: EntityReservationIdentity) =>
    JSON.stringify([item.namespace, item.entity, item.sourceKey]);
  const ordered = (rows: EntityReservationIdentity[]) =>
    [...rows].sort((a, b) => key(a).localeCompare(key(b)));
  expect(result.digest).toBe(
    stagedSnapshotDigest({
      proposed: ordered(proposed),
      retained: ordered(retained),
    })
  );
  expect(result.missing).toHaveLength(1);
  expect(result.matching).toHaveLength(5998);
  expect(result.conflicts).toEqual([
    { nativeId: proposed[1]?.nativeId, reason: 'lineage_changed' },
  ]);
});
