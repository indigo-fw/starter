import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const existingBillingScope = z
  .object({ userId: z.string().uuid(), organizationId: z.string().uuid() })
  .strict();
export const existingBillingRequest = existingBillingScope
  .extend({
    id: z.string().uuid(),
    continuityId: z.string().uuid(),
    sourceKey: z.string().min(1).max(96),
    evidenceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type ExistingBillingRequest = Readonly<
  z.infer<typeof existingBillingRequest>
>;
export const existingCancellationResponse = z
  .object({
    state: z.enum(['pending', 'confirmed', 'review']),
    evidenceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type ExistingCancellationResponse = z.infer<
  typeof existingCancellationResponse
>;
/** Both methods must use the same durable operation identity. observe cannot issue a new cancellation. */
export interface ExistingBillerAdapter {
  cancel(
    request: ExistingBillingRequest
  ): Promise<ExistingCancellationResponse>;
  observe(
    request: ExistingBillingRequest
  ): Promise<ExistingCancellationResponse>;
}
export const existingBillerHandover = z
  .object({
    request: existingBillingRequest,
    cancellationEvidenceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    // Stable identity of independently verified operational retirement, not a legacy database row.
    sourceFenceId: z.string().uuid(),
    targetDeploymentId: z.string().uuid(),
    sourceSnapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sourceFinanceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sourceUsagePermanentlyBlocked: z.literal(true),
    sourceBillingPermanentlyBlocked: z.literal(true),
    hostedAgreementsStopped: z.literal(true),
    externalCheckoutsTerminal: z.literal(true),
    unresolvedPayments: z.literal(0),
    observedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type ExistingBillerHandover = z.infer<typeof existingBillerHandover>;
export function existingBillingDigest(value: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item: unknown) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(
              Object.entries(item).sort(([a], [b]) => a.localeCompare(b))
            )
          : item
      )
    )
    .digest('hex');
}
export function existingBillingRefusal(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Existing billing needs current ownership and verified cancellation or exclusive-biller evidence',
  });
}
