import type { PurchaseCheckoutEvidenceReader } from '../types/purchase-analytics';
import {
  purchaseAttributions as captures,
  purchaseAnalyticsConsents as consents,
  checkoutAnalyticsOrigins as origins,
} from './purchase-attribution-record';
import { TRPCError } from '@trpc/server';
import { and, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { isDuplicateKeyError } from '@/core/crud/drizzle-utils';
import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';

assertServerRuntime();

const textUuid = z.string().uuid();
const uuid = textUuid.transform((value) => value.toLowerCase());
const scopeSchema = z
  .object({
    userId: textUuid,
    deploymentId: uuid,
    siteId: uuid,
    measurementId: z.string().regex(/^G-[A-Z0-9]{4,20}$/),
  })
  .strict();
const policySchema = z
  .object({
    version: z.string().min(1).max(80),
    categories: z.array(z.string().min(1).max(64)).min(2).max(20),
  })
  .strict()
  .refine(
    (v) =>
      new Set(v.categories).size === v.categories.length &&
      v.categories.includes('necessary') &&
      v.categories.includes('analytics')
  );
const decisionSchema = z
  .object({
    scope: scopeSchema,
    commandId: uuid,
    expectedRevision: uuid.nullable(),
    status: z.enum(['granted', 'denied']),
    policy: policySchema,
  })
  .strict();
const captureScopeSchema = scopeSchema
  .extend({
    organizationId: textUuid,
    checkoutKind: z.enum(['subscription', 'token_pack', 'store_order']),
    checkoutId: uuid,
  })
  .strict();
const captureSchema = z
  .object({
    scope: captureScopeSchema,
    consentRevision: uuid,
    policy: policySchema,
    clientId: z.string().regex(/^[1-9]\d{0,19}\.[1-9]\d{0,19}$/),
    sessionId: z.string().regex(/^[1-9]\d{0,15}$/),
  })
  .strict();
export type PurchaseConsentScope = z.input<typeof scopeSchema>;
export type PurchaseConsentDecision = z.input<typeof decisionSchema>;
export type PurchaseAnalyticsPolicy = z.input<typeof policySchema>;
export type PurchaseCaptureScope = z.input<typeof captureScopeSchema>;
export type PurchaseCaptureInput = z.input<typeof captureSchema>;
export type PurchaseCheckoutAuthorizer = (
  tx: DrizzleDBOrTx,
  scope: Readonly<PurchaseCaptureScope>
) => Promise<boolean>;

function conflict(): never {
  throw new TRPCError({
    code: 'CONFLICT',
    message: 'Purchase attribution scope or revision changed',
  });
}
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid purchase attribution input',
    });
  return result.data;
}
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const policyDigest = (policy: z.infer<typeof policySchema>) =>
  digest([policy.version, [...policy.categories].sort()]);
function scopeWhere(scope: PurchaseConsentScope) {
  return and(
    eq(consents.userId, scope.userId),
    eq(consents.deploymentId, scope.deploymentId),
    eq(consents.siteId, scope.siteId)
  );
}
export async function lockPurchaseConsent(
  tx: DrizzleDBOrTx,
  scope: PurchaseConsentScope
) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
      'purchase-consent-v1',
      scope.deploymentId,
      scope.siteId,
      scope.userId,
    ])},0))`
  );
}

/** Explicit user choice only. Cached cookies must not call this as an automatic grant. */
export async function recordPurchaseAnalyticsConsent(
  db: DrizzleDB,
  raw: PurchaseConsentDecision,
  now = new Date()
) {
  const input = parse(decisionSchema, raw),
    at = parse(z.date(), now);
  const policySha256 = policyDigest(input.policy);
  const commandSha256 = digest([
    input.scope,
    input.commandId,
    input.expectedRevision,
    input.status,
    policySha256,
  ]);
  return withUserWrite(db, input.scope.userId, async (tx) => {
    await lockPurchaseConsent(tx, input.scope);
    const [existing] = await tx
      .select()
      .from(consents)
      .where(scopeWhere(input.scope))
      .limit(1)
      .for('update');
    if (existing?.lastCommandId === input.commandId) {
      if (existing.commandSha256 !== commandSha256) conflict();
      return {
        revision: existing.revision,
        status: existing.status,
        replayed: true,
      };
    }
    if (
      (existing?.revision ?? null) !== input.expectedRevision ||
      (existing && existing.decidedAt > at)
    )
      conflict();
    await tx
      .delete(captures)
      .where(
        and(
          eq(captures.userId, input.scope.userId),
          eq(captures.deploymentId, input.scope.deploymentId),
          eq(captures.siteId, input.scope.siteId)
        )
      );
    const value = {
      ...input.scope,
      revision: crypto.randomUUID(),
      lastCommandId: input.commandId,
      commandSha256,
      status: input.status,
      policySha256,
      decidedAt: at,
    };
    if (existing)
      await tx.update(consents).set(value).where(eq(consents.id, existing.id));
    else
      await tx.insert(consents).values({ id: crypto.randomUUID(), ...value });
    return { revision: value.revision, status: value.status, replayed: false };
  });
}

/** Server-resolved scope and a SQL-only current checkout authorizer are mandatory. */
export async function capturePurchaseAttribution(
  db: DrizzleDB,
  raw: PurchaseCaptureInput,
  authorize: PurchaseCheckoutAuthorizer,
  now = new Date()
) {
  const input = parse(captureSchema, raw),
    at = parse(z.date(), now);
  const sessionStarted = Number(input.sessionId) * 1000;
  if (
    !Number.isSafeInteger(sessionStarted) ||
    sessionStarted <= 0 ||
    sessionStarted > at.getTime() ||
    at.getTime() - sessionStarted >= 86400000
  )
    return { status: 'skipped' as const, reason: 'session_expired' as const };
  return withUserWrite(db, input.scope.userId, async (tx) => {
    await lockPurchaseConsent(tx, input.scope);
    const [consent] = await tx
      .select()
      .from(consents)
      .where(scopeWhere(input.scope))
      .limit(1)
      .for('share');
    if (
      !consent ||
      consent.status !== 'granted' ||
      consent.revision !== input.consentRevision ||
      consent.measurementId !== input.scope.measurementId ||
      consent.policySha256 !== policyDigest(input.policy) ||
      consent.decidedAt > at
    )
      return { status: 'skipped' as const, reason: 'consent_missing' as const };
    if (!(await authorize(tx, Object.freeze({ ...input.scope }))))
      return {
        status: 'skipped' as const,
        reason: 'checkout_unavailable' as const,
      };
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
        'purchase-capture-v1',
        input.scope.deploymentId,
        input.scope.checkoutKind,
        input.scope.checkoutId,
      ])},0))`
    );
    const [existing] = await tx
      .select()
      .from(captures)
      .where(
        and(
          eq(captures.deploymentId, input.scope.deploymentId),
          eq(captures.checkoutKind, input.scope.checkoutKind),
          eq(captures.checkoutId, input.scope.checkoutId)
        )
      )
      .limit(1)
      .for('update');
    if (existing) {
      if (
        existing.userId !== input.scope.userId ||
        existing.organizationId !== input.scope.organizationId ||
        existing.siteId !== input.scope.siteId ||
        existing.measurementId !== input.scope.measurementId
      )
        conflict();
      if (existing.expiresAt > at) {
        if (
          existing.clientId !== input.clientId ||
          existing.sessionId !== input.sessionId ||
          existing.consentRevision !== consent.revision
        )
          conflict();
        return {
          status: 'existing' as const,
          id: existing.id,
          expiresAt: existing.expiresAt,
        };
      }
      if (existing.nativePaymentId) conflict();
      await tx.delete(captures).where(eq(captures.id, existing.id));
    }
    const id = crypto.randomUUID(),
      expiresAt = new Date(sessionStarted + 86400000);
    await tx.insert(captures).values({
      id,
      ...input.scope,
      consentId: consent.id,
      consentRevision: consent.revision,
      policySha256: consent.policySha256,
      clientId: input.clientId,
      sessionId: input.sessionId,
      capturedAt: at,
      expiresAt,
    });
    return { status: 'captured' as const, id, expiresAt };
  });
}

/** Internal read only. The caller still verifies checkout ownership and payment correlation. */
export async function readPurchaseAttribution(
  db: Pick<DrizzleDB, 'select'>,
  raw: PurchaseCaptureScope,
  policy: PurchaseAnalyticsPolicy,
  now = new Date()
) {
  const scope = parse(captureScopeSchema, raw),
    currentPolicy = parse(policySchema, policy),
    at = parse(z.date(), now);
  const [row] = await db
    .select({ capture: captures })
    .from(captures)
    .innerJoin(
      consents,
      and(
        eq(consents.id, captures.consentId),
        eq(consents.revision, captures.consentRevision),
        eq(consents.status, 'granted'),
        eq(consents.measurementId, captures.measurementId),
        eq(consents.policySha256, captures.policySha256)
      )
    )
    .where(
      and(
        eq(captures.userId, scope.userId),
        eq(captures.deploymentId, scope.deploymentId),
        eq(captures.siteId, scope.siteId),
        eq(captures.organizationId, scope.organizationId),
        eq(captures.measurementId, scope.measurementId),
        eq(captures.checkoutKind, scope.checkoutKind),
        eq(captures.checkoutId, scope.checkoutId),
        eq(consents.policySha256, policyDigest(currentPolicy)),
        lte(consents.decidedAt, at),
        gt(captures.expiresAt, at),
        lte(captures.capturedAt, at),
        userWritableCondition(scope.userId)
      )
    )
    .limit(1);
  return row?.capture ?? null;
}

const bindingSchema = z
  .object({ scope: captureScopeSchema, policy: policySchema })
  .strict();
const evidenceSchema = z
  .object({
    checkoutId: uuid,
    kind: z.enum(['subscription', 'token_pack', 'store_order']),
    userId: textUuid,
    organizationId: textUuid,
    providerId: z.string().min(1).max(50),
    nativePaymentId: uuid,
    state: z.enum(['settled', 'refunded']),
    receipt: z
      .object({
        reference: z.string().min(1).max(255),
        amountCents: z.number().int().min(0).max(2147483647),
        currency: z.string().regex(/^[a-z]{3}$/),
        paidAt: z.date(),
      })
      .strict(),
  })
  .strict();

/** Bind only original checkout evidence under current server policy. This does not queue or send an event. */
export async function bindPurchaseAttribution(
  db: DrizzleDB,
  raw: z.input<typeof bindingSchema>,
  readEvidence: PurchaseCheckoutEvidenceReader,
  now = new Date()
) {
  const { scope, policy } = parse(bindingSchema, raw),
    at = parse(z.date(), now);
  const skip = (
    reason:
      | 'origin_unavailable'
      | 'capture_unavailable'
      | 'payment_unavailable'
      | 'outside_session'
  ) => ({ status: 'skipped' as const, reason });
  const sameOrigin = and(
    eq(origins.checkoutId, scope.checkoutId),
    eq(origins.checkoutKind, scope.checkoutKind),
    eq(origins.deploymentId, scope.deploymentId),
    eq(origins.siteId, scope.siteId),
    eq(origins.userId, scope.userId),
    eq(origins.organizationId, scope.organizationId),
    eq(origins.measurementId, scope.measurementId)
  );
  const [origin] = await db
    .select({ id: origins.id })
    .from(origins)
    .where(sameOrigin)
    .limit(1);
  if (!origin) return skip('origin_unavailable');
  try {
    return await withUserWrite(db, scope.userId, async (tx) => {
      await lockPurchaseConsent(tx, scope);
      const [currentOrigin] = await tx
        .select({ id: origins.id })
        .from(origins)
        .where(and(sameOrigin, eq(origins.id, origin.id)))
        .limit(1)
        .for('share');
      if (!currentOrigin) return skip('origin_unavailable');
      const capture = await readPurchaseAttribution(tx, scope, policy, at);
      if (!capture) return skip('capture_unavailable');
      const rawEvidence = await readEvidence(tx, {
        checkoutId: scope.checkoutId,
        checkoutKind: scope.checkoutKind,
        organizationId: scope.organizationId,
        userId: scope.userId,
      });
      if (!rawEvidence) return skip('payment_unavailable');
      const evidence = parse(evidenceSchema, rawEvidence);
      if (
        evidence.checkoutId !== scope.checkoutId ||
        evidence.kind !== scope.checkoutKind ||
        evidence.organizationId !== scope.organizationId ||
        evidence.userId !== scope.userId
      )
        conflict();
      if (evidence.state !== 'settled' || evidence.receipt.amountCents === 0)
        return skip('payment_unavailable');
      if (
        evidence.receipt.paidAt < capture.capturedAt ||
        evidence.receipt.paidAt > at ||
        evidence.receipt.paidAt >= capture.expiresAt
      )
        return skip('outside_session');
      if (capture.nativePaymentId) {
        if (
          capture.nativePaymentId !== evidence.nativePaymentId ||
          capture.paymentKind !== evidence.kind
        )
          conflict();
        return {
          status: 'existing' as const,
          captureId: capture.id,
          nativePaymentId: evidence.nativePaymentId,
        };
      }
      const [bound] = await tx
        .update(captures)
        .set({
          nativePaymentId: evidence.nativePaymentId,
          paymentKind: evidence.kind,
          boundAt: at,
        })
        .where(
          and(
            eq(captures.id, capture.id),
            eq(captures.consentRevision, capture.consentRevision),
            isNull(captures.nativePaymentId)
          )
        )
        .returning({ id: captures.id });
      return bound
        ? {
            status: 'bound' as const,
            captureId: bound.id,
            nativePaymentId: evidence.nativePaymentId,
          }
        : skip('capture_unavailable');
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) conflict();
    throw error;
  }
}

/** Bounded retention sweep; repeat while a complete batch is returned. */
export async function purgeExpiredPurchaseAttributions(
  db: DrizzleDB,
  now = new Date()
) {
  const at = parse(z.date(), now);
  return db.transaction(async (tx) => {
    const expired = await tx
      .select({ id: captures.id })
      .from(captures)
      .where(lte(captures.expiresAt, at))
      .orderBy(captures.expiresAt, captures.id)
      .limit(500)
      .for('update', { skipLocked: true });
    if (!expired.length) return 0;
    const ids = expired.map((row) => row.id);
    await tx.delete(captures).where(inArray(captures.id, ids));
    return ids.length;
  });
}
