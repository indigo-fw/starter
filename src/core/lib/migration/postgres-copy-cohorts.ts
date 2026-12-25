import { TRPCError } from '@trpc/server';
import { z } from 'zod';

export const postgresCopyCohortLimits = Object.freeze({
  maximumUnits: 64,
  maximumSelectedRows: 500000,
  maximumSelectedBytes: 128 * 1024 ** 2,
});
const budgetSchema = z
  .object({
    maximumUnits: z
      .number()
      .int()
      .min(1)
      .max(postgresCopyCohortLimits.maximumUnits),
    maximumSelectedRows: z
      .number()
      .int()
      .min(1)
      .max(postgresCopyCohortLimits.maximumSelectedRows),
    maximumSelectedBytes: z
      .number()
      .int()
      .min(1)
      .max(postgresCopyCohortLimits.maximumSelectedBytes),
  })
  .strict();
const unitsSchema = z
  .array(
    z
      .object({
        key: z.string().min(1).max(128),
        selectedRows: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        selectedBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      })
      .strict()
  )
  .min(1)
  .max(4096);
function refuse(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Complete migration selections must fit unchanged COPY cohort budgets',
  });
}

/** Plans consecutive complete selections. Caller owns authenticated measurements; this pure plan grants no archive, SQL or write authority. */
export function planPostgresCopyCohorts(input: {
  units: readonly {
    key: string;
    selectedRows: number;
    selectedBytes: number;
  }[];
  budget?: {
    maximumUnits: number;
    maximumSelectedRows: number;
    maximumSelectedBytes: number;
  };
}) {
  try {
    const budget = budgetSchema.parse(input.budget ?? postgresCopyCohortLimits),
      units = unitsSchema.parse(input.units);
    if (new Set(units.map((unit) => unit.key)).size !== units.length) refuse();
    const cohorts: {
      keys: readonly string[];
      selectedRows: number;
      selectedBytes: number;
    }[] = [];
    let keys: string[] = [],
      rows = 0,
      bytes = 0;
    const flush = () => {
      if (!keys.length) return;
      cohorts.push(
        Object.freeze({
          keys: Object.freeze(keys),
          selectedRows: rows,
          selectedBytes: bytes,
        })
      );
      keys = [];
      rows = 0;
      bytes = 0;
    };
    for (const unit of units) {
      if (
        unit.selectedRows > budget.maximumSelectedRows ||
        unit.selectedBytes > budget.maximumSelectedBytes
      )
        refuse();
      if (
        keys.length === budget.maximumUnits ||
        unit.selectedRows > budget.maximumSelectedRows - rows ||
        unit.selectedBytes > budget.maximumSelectedBytes - bytes
      )
        flush();
      keys.push(unit.key);
      rows += unit.selectedRows;
      bytes += unit.selectedBytes;
    }
    flush();
    return Object.freeze({
      budget: Object.freeze(budget),
      cohorts: Object.freeze(cohorts),
      totalUnits: units.length,
      totalSelectedRows: units.reduce(
        (total, unit) => total + unit.selectedRows,
        0
      ),
      totalSelectedBytes: units.reduce(
        (total, unit) => total + unit.selectedBytes,
        0
      ),
    });
  } catch {
    return refuse();
  }
}
