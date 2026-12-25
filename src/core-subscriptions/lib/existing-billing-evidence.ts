import {
  existingBillerHandover,
  existingBillingDigest,
  existingBillingRefusal,
  existingBillingRequest,
} from './existing-billing-contract';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const existingBillingStatement = z
  .object({
    kind: z.enum(['inspection', 'cancellation', 'handover']),
    request: existingBillingRequest,
    targetDeploymentId: z.string().uuid(),
    state: z.enum(['pending', 'confirmed', 'review']),
    cancellationEvidenceSha256: sha,
    sourceSnapshotSha256: sha,
    sourceFinanceSha256: sha,
    unresolvedPayments: z.number().int().min(0).max(100000),
    knownHostedAgreements: z.number().int().min(0).max(100),
    operationalRetirementSha256: sha.nullable(),
    observedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    handover: existingBillerHandover.nullable(),
  })
  .strict();
export type ExistingBillingStatement = z.infer<typeof existingBillingStatement>;
export const existingBillingEnvelope = z
  .object({ payload: z.string().min(1).max(16384), signature: sha })
  .strict();
function key(value: string) {
  return Buffer.from(
    z
      .string()
      .regex(/^[a-f0-9]{64,128}$/)
      .refine((input) => input.length % 2 === 0)
      .parse(value),
    'hex'
  );
}
function signature(payload: string, secret: string) {
  return createHmac('sha256', key(secret))
    .update('indigo-existing-billing-evidence-v1\n' + payload)
    .digest('hex');
}
function checked(value: unknown) {
  const statement = existingBillingStatement.parse(value);
  if (
    statement.state === 'confirmed' &&
    (statement.operationalRetirementSha256 === null ||
      statement.unresolvedPayments !== 0)
  )
    existingBillingRefusal();
  if ((statement.kind === 'handover') !== (statement.handover !== null))
    existingBillingRefusal();
  if (
    statement.handover &&
    (statement.state !== 'confirmed' ||
      statement.handover.targetDeploymentId !== statement.targetDeploymentId ||
      existingBillingDigest(statement.handover.request) !==
        existingBillingDigest(statement.request) ||
      statement.handover.cancellationEvidenceSha256 !==
        statement.cancellationEvidenceSha256 ||
      statement.handover.sourceSnapshotSha256 !==
        statement.sourceSnapshotSha256 ||
      statement.handover.sourceFinanceSha256 !==
        statement.sourceFinanceSha256 ||
      statement.handover.observedAt !== statement.observedAt ||
      statement.handover.expiresAt !== statement.expiresAt)
  )
    existingBillingRefusal();
  Object.freeze(statement.request);
  if (statement.handover) {
    Object.freeze(statement.handover.request);
    Object.freeze(statement.handover);
  }
  return Object.freeze(statement);
}
export function signExistingBillingStatement(
  value: ExistingBillingStatement,
  secret: string
) {
  const payload = JSON.stringify(checked(value));
  if (Buffer.byteLength(payload) > 16384) existingBillingRefusal();
  return existingBillingEnvelope.parse({
    payload,
    signature: signature(payload, secret),
  });
}
/** Evidence is produced by separate trusted tooling. It never requires hooks, tables, triggers or endpoints in a legacy application. */
export function authenticateExistingBillingStatement(
  input: unknown,
  secret: string,
  deploymentId: string
) {
  z.string().uuid().parse(deploymentId);
  const signed = existingBillingEnvelope.parse(input);
  if (
    Buffer.byteLength(signed.payload) > 16384 ||
    !timingSafeEqual(
      Buffer.from(signed.signature, 'hex'),
      Buffer.from(signature(signed.payload, secret), 'hex')
    )
  )
    existingBillingRefusal();
  const value = checked(JSON.parse(signed.payload));
  if (value.targetDeploymentId !== deploymentId) existingBillingRefusal();
  return value;
}
/** Fresh evidence for inspection or new cancellation imports. Held-account handover additionally enforces its own database clock; exact released replay changes nothing. */
export function readExistingBillingStatement(
  input: unknown,
  secret: string,
  deploymentId: string,
  now = Date.now()
) {
  const value = authenticateExistingBillingStatement(
      input,
      secret,
      deploymentId
    ),
    observed = Date.parse(value.observedAt),
    expires = Date.parse(value.expiresAt);
  if (
    value.targetDeploymentId !== deploymentId ||
    !Number.isFinite(now) ||
    observed > now ||
    now - observed > 300000 ||
    expires <= now ||
    expires <= observed ||
    expires - observed > 300000
  )
    existingBillingRefusal();
  return value;
}
