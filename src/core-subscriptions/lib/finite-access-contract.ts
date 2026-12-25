import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { FiniteAccessState } from '@/core-subscriptions/types/finite-access';

export const finiteAccessDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const finiteAccessInstant = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/)
  .refine((value) => {
    const milliseconds = value.slice(0, 23).replace(' ', 'T') + 'Z';
    const date = new Date(milliseconds);
    return (
      Number.isFinite(date.getTime()) && date.toISOString() === milliseconds
    );
  });
export const finiteAccessScope = z
  .object({ organizationId: z.string().uuid(), userId: z.string().uuid() })
  .strict();
export const finiteAccessProposal = finiteAccessScope
  .extend({
    id: z.string().uuid(),
    sourceKey: z
      .string()
      .min(1)
      .max(96)
      .regex(/^[a-z0-9][a-z0-9:._-]*$/),
    planId: z.string().min(1).max(50),
    validFrom: finiteAccessInstant,
    validUntil: finiteAccessInstant,
    reviewAfter: finiteAccessInstant.nullable(),
    observedAt: finiteAccessInstant,
    evidenceSha256: finiteAccessDigest,
  })
  .strict()
  .refine(
    (row) =>
      row.validUntil > row.validFrom &&
      row.observedAt < row.validUntil &&
      (row.reviewAfter === null ||
        (row.reviewAfter > row.validFrom && row.reviewAfter <= row.validUntil))
  );
export type FiniteAccessProposal = z.infer<typeof finiteAccessProposal>;

/** Feature-only evidence. This type intentionally cannot stand in for a native paid subscription. */
export type FinitePlanAccess = Readonly<{
  kind: 'finite';
  id: string;
  planId: string;
  validFrom: string;
  validUntil: string;
  reviewAfter: string | null;
  evidenceSha256: string;
  paidPeriodVerified: false;
  authorizesPayments: false;
}>;

export function finiteAccessRefusal(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Finite access requires current reviewed ownership, evidence and deadlines',
  });
}

/** Recheck at the database observation time; never let an earlier reviewed timestamp extend access. */
export function finiteAccessIsCurrent(
  value: {
    state: string;
    validFrom: string;
    validUntil: string;
    reviewAfter: string | null;
    observedAt: string;
  },
  now: string
): boolean {
  const instant = finiteAccessInstant.safeParse(now),
    row = z
      .object({
        state: z.enum(Object.values(FiniteAccessState)),
        validFrom: finiteAccessInstant,
        validUntil: finiteAccessInstant,
        reviewAfter: finiteAccessInstant.nullable(),
        observedAt: finiteAccessInstant,
      })
      .strict()
      .safeParse(value);
  if (!instant.success || !row.success) finiteAccessRefusal();
  const data = row.data;
  if (
    data.validUntil <= data.validFrom ||
    data.observedAt >= data.validUntil ||
    (data.reviewAfter !== null &&
      (data.reviewAfter <= data.validFrom ||
        data.reviewAfter > data.validUntil))
  )
    finiteAccessRefusal();
  return (
    data.state === FiniteAccessState.ENABLED &&
    data.observedAt <= now &&
    data.validFrom <= now &&
    data.validUntil > now &&
    (data.reviewAfter === null || data.reviewAfter > now)
  );
}
