import { existingBillingDigest } from '../lib/existing-billing-contract';
import {
  type ExistingBillingStatement,
  authenticateExistingBillingStatement,
  readExistingBillingStatement,
  signExistingBillingStatement,
} from '../lib/existing-billing-evidence';
import { createExistingBillingQueue } from '../lib/existing-billing-queue';
import { createHmac, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';

const key = 'a'.repeat(64),
  deployment = randomUUID(),
  now = Date.parse('2026-11-04T18:00:00Z');
function fixture(): ExistingBillingStatement {
  return {
    kind: 'cancellation',
    request: {
      id: randomUUID(),
      userId: randomUUID(),
      organizationId: randomUUID(),
      continuityId: randomUUID(),
      sourceKey: 'legacy:subscription:7',
      evidenceSha256: 'b'.repeat(64),
    },
    targetDeploymentId: deployment,
    state: 'pending',
    cancellationEvidenceSha256: 'c'.repeat(64),
    sourceSnapshotSha256: 'd'.repeat(64),
    sourceFinanceSha256: 'e'.repeat(64),
    unresolvedPayments: 0,
    knownHostedAgreements: 1,
    operationalRetirementSha256: null,
    observedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
    handover: null,
  };
}
function raw(value: unknown) {
  const payload = JSON.stringify(value);
  return {
    payload,
    signature: createHmac('sha256', Buffer.from(key, 'hex'))
      .update('indigo-existing-billing-evidence-v1\n' + payload)
      .digest('hex'),
  };
}
it('authenticates exact deployment, complete request and frozen nested evidence', () => {
  const input = fixture(),
    result = readExistingBillingStatement(
      signExistingBillingStatement(input, key),
      key,
      deployment,
      now
    );
  expect(result).toEqual(input);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.request)).toBe(true);
});
it('rejects tampering, wrong keys, wrong deployment and unexpected fields', () => {
  const input = fixture(),
    signed = signExistingBillingStatement(input, key);
  for (const envelope of [
    { ...signed, payload: signed.payload + ' ' },
    { ...signed, extra: true },
    raw({ ...input, extra: true }),
  ])
    expect(() =>
      readExistingBillingStatement(envelope, key, deployment, now)
    ).toThrow();
  expect(() =>
    readExistingBillingStatement(signed, 'f'.repeat(64), deployment, now)
  ).toThrow();
  expect(() =>
    readExistingBillingStatement(signed, key, randomUUID(), now)
  ).toThrow();
});
it.each([
  { observedAt: new Date(now + 1).toISOString() },
  { expiresAt: new Date(now).toISOString() },
  { observedAt: new Date(now - 300001).toISOString() },
  { expiresAt: new Date(now + 300001).toISOString() },
])('refuses invalid evidence clocks: %j', (change) => {
  const signed = raw({ ...fixture(), ...change });
  expect(() =>
    readExistingBillingStatement(signed, key, deployment, now)
  ).toThrow();
});
it('separates authentication from fresh authority, with no expiry bypass on the fresh reader', () => {
  const input = fixture(),
    signed = signExistingBillingStatement(input, key);
  expect(authenticateExistingBillingStatement(signed, key, deployment)).toEqual(
    input
  );
  expect(() =>
    readExistingBillingStatement(signed, key, deployment, now + 60001)
  ).toThrow();
});
it('does not promote a provider response into exclusive source retirement', () => {
  expect(() =>
    signExistingBillingStatement({ ...fixture(), state: 'confirmed' }, key)
  ).toThrow();
  expect(() =>
    signExistingBillingStatement(
      {
        ...fixture(),
        state: 'confirmed',
        operationalRetirementSha256: 'f'.repeat(64),
        unresolvedPayments: 1,
      },
      key
    )
  ).toThrow();
});
it('requires handover kind and all duplicated proof fields to agree', () => {
  const value = fixture();
  value.kind = 'handover';
  value.state = 'confirmed';
  value.operationalRetirementSha256 = 'f'.repeat(64);
  value.handover = {
    request: value.request,
    cancellationEvidenceSha256: value.cancellationEvidenceSha256,
    sourceFenceId: randomUUID(),
    targetDeploymentId: deployment,
    sourceSnapshotSha256: value.sourceSnapshotSha256,
    sourceFinanceSha256: value.sourceFinanceSha256,
    sourceUsagePermanentlyBlocked: true,
    sourceBillingPermanentlyBlocked: true,
    hostedAgreementsStopped: true,
    externalCheckoutsTerminal: true,
    unresolvedPayments: 0,
    observedAt: value.observedAt,
    expiresAt: value.expiresAt,
  };
  expect(
    readExistingBillingStatement(
      signExistingBillingStatement(value, key),
      key,
      deployment,
      now
    )
  ).toEqual(value);
  for (const handover of [
    { ...value.handover, sourceFinanceSha256: '1'.repeat(64) },
    { ...value.handover, request: { ...value.request, id: randomUUID() } },
    { ...value.handover, expiresAt: new Date(now + 50000).toISOString() },
  ])
    expect(() =>
      authenticateExistingBillingStatement(
        raw({ ...value, handover }),
        key,
        deployment
      )
    ).toThrow();
  expect(() =>
    signExistingBillingStatement({ ...value, handover: null }, key)
  ).toThrow();
  expect(() =>
    signExistingBillingStatement({ ...value, kind: 'inspection' }, key)
  ).toThrow();
});
it('queues stable pending evidence without source or vendor calls', async () => {
  const value = fixture(),
    queue = createExistingBillingQueue();
  const expected = {
    state: 'pending',
    evidenceSha256: existingBillingDigest({
      request: value.request,
      policy: 'queued-existing-cancellation-v1',
    }),
  };
  expect(await queue.cancel(value.request)).toEqual(expected);
  expect(await queue.observe(value.request)).toEqual(expected);
  expect(Object.isFrozen(queue)).toBe(true);
});
