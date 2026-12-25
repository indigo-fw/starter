import {
  incrementalJsonByteLength,
  incrementalJsonSnapshotDigest,
} from '../incremental-json-byte-length';
import { incrementalStagedSnapshotDigest } from '../incremental-snapshot-digest';
import { expect, it, vi } from 'vitest';

vi.mock('node:buffer', async (original) => {
  const actual = await original<typeof import('node:buffer')>();
  return {
    ...actual,
    constants: { ...actual.constants, MAX_STRING_LENGTH: 32 },
  };
});

it('keeps later callbacks and native normalization when an inert prefix exceeds the fast-path budget', () => {
  function scenario() {
    let calls = 0;
    return {
      value: {
        prefix: 'x'.repeat(100),
        get later() {
          calls++;
          return '😀';
        },
      },
      calls: () => calls,
    };
  }
  const left = scenario(),
    right = scenario();
  expect(incrementalJsonByteLength(left.value)).toBe(
    Buffer.byteLength(JSON.stringify(right.value))
  );
  expect(left.calls()).toBe(1);
  expect(right.calls()).toBe(1);
  const a = scenario(),
    b = scenario();
  expect(incrementalJsonSnapshotDigest(a.value)).toBe(
    incrementalStagedSnapshotDigest(
      JSON.parse(JSON.stringify(b.value)) as unknown
    )
  );
  expect(a.calls()).toBe(1);
  expect(b.calls()).toBe(1);
});
