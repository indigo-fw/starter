import {
  planPostgresCopyCohorts,
  postgresCopyCohortLimits,
} from '../migration/postgres-copy-cohorts';
import { expect, it } from 'vitest';

const unit = (key: string, selectedRows = 1, selectedBytes = 1) => ({
  key,
  selectedRows,
  selectedBytes,
});
it('partitions the measured populated predecessor workload without splitting a complete scope', () => {
  const result = planPostgresCopyCohorts({
    units: [unit('54', 135018, 75789078), unit('55', 135018, 75789078)],
  });
  expect(result.cohorts.map((cohort) => cohort.keys)).toEqual([['54'], ['55']]);
  expect(result.totalSelectedRows).toBe(270036);
  expect(result.totalSelectedBytes).toBe(151578156);
});
it('shares small ordered selections and partitions on the unchanged row ceiling', () => {
  const result = planPostgresCopyCohorts({
    units: [unit('a', 250000), unit('b', 250000), unit('c')],
  });
  expect(result.cohorts.map((cohort) => cohort.keys)).toEqual([
    ['a', 'b'],
    ['c'],
  ]);
  expect(result.cohorts[0]?.selectedRows).toBe(500000);
});
it('partitions sixty-five empty selections at sixty-four without dropping a unit', () => {
  const result = planPostgresCopyCohorts({
    units: Array.from({ length: 65 }, (_, index) => unit(String(index), 0, 0)),
  });
  expect(result.cohorts.map((cohort) => cohort.keys.length)).toEqual([64, 1]);
  expect(result.cohorts.flatMap((cohort) => cohort.keys)).toEqual(
    Array.from({ length: 65 }, (_, index) => String(index))
  );
});
it('keeps the exact byte boundary and refuses an individually oversized selection', () => {
  expect(
    planPostgresCopyCohorts({
      units: [unit('a', 1, 128 * 1024 ** 2), unit('b')],
    }).cohorts
  ).toHaveLength(2);
  expect(() =>
    planPostgresCopyCohorts({
      units: [unit('a'), unit('too-large', 1, 128 * 1024 ** 2 + 1)],
    })
  ).toThrow('unchanged COPY');
  expect(() =>
    planPostgresCopyCohorts({ units: [unit('too-many', 500001)] })
  ).toThrow('unchanged COPY');
});
it('permits reduced budgets while refusing attempts to enlarge any ceiling', () => {
  expect(
    planPostgresCopyCohorts({
      units: [unit('a'), unit('b')],
      budget: {
        maximumUnits: 1,
        maximumSelectedRows: 1,
        maximumSelectedBytes: 1,
      },
    }).cohorts
  ).toHaveLength(2);
  for (const field of [
    'maximumUnits',
    'maximumSelectedRows',
    'maximumSelectedBytes',
  ] as const)
    expect(() =>
      planPostgresCopyCohorts({
        units: [unit('a')],
        budget: {
          ...postgresCopyCohortLimits,
          [field]: postgresCopyCohortLimits[field] + 1,
        },
      })
    ).toThrow();
});
it('refuses duplicates, malformed counters and excessive input before returning any cohort', () => {
  for (const units of [
    [unit('a'), unit('a')],
    [unit('')],
    [unit('a', NaN)],
    [unit('a', -1)],
    [unit('a', 1, Infinity)],
    [unit('a', 1.5)],
    Array.from({ length: 4097 }, (_, index) => unit(String(index))),
  ])
    expect(() => planPostgresCopyCohorts({ units })).toThrow('unchanged COPY');
});
it('detaches caller input and freezes all published scalar cohorts', () => {
  const units = [unit('a'), unit('b')],
    result = planPostgresCopyCohorts({ units });
  units[0] = unit('changed', 500000, 100);
  expect(result.cohorts[0]?.keys).toEqual(['a', 'b']);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.cohorts)).toBe(true);
  expect(Object.isFrozen(result.cohorts[0])).toBe(true);
  expect(Object.isFrozen(result.cohorts[0]?.keys)).toBe(true);
});
