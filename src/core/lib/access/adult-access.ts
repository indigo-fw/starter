import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import type { DrizzleDBOrTx } from '@/server/db';

/**
 * Adult-content access extension point.
 *
 * Age and region rules are legal policy that differs per deployment, so the
 * framework only asks the question and the project answers it. Without a
 * registered policy every request is denied: installing a module that can show
 * adult content never makes it visible by itself.
 *
 * Two different questions are asked here. "May this person use the feature" and
 * "may this person receive explicit files" can have different answers, so a
 * caller that only opens a feature says so with `access: 'function'`. Every
 * other request is treated as one for explicit files.
 */
export type AdultAccessDenial =
  /** The customer must complete (stronger) age verification first. */
  | 'age_verification_required'
  /** Explicit files are part of a paid membership in this deployment. */
  | 'membership_required'
  /** Adult content is not offered in the customer's region at all. */
  | 'region_blocked'
  /** The deployment has not registered an adult access policy. */
  | 'not_configured';

export type AdultAccessDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason: AdultAccessDenial;
      /** Verification level the customer would need, when the policy has levels. */
      requiredLevel?: number;
    };

export type AdultAccessKind = 'function' | 'files';

export interface AdultAccessScope {
  userId: string;
  organizationId: string;
  /** Feature asking, for audit and per-feature rules, e.g. "chat.scenes". */
  purpose: string;
  /**
   * `files` (the default) hands over explicit photos, videos or their URLs.
   * `function` only runs a feature: whatever it makes is checked again with
   * `files` before anyone receives it.
   */
  access?: AdultAccessKind;
}

export type AdultAccessPolicy = (
  scope: AdultAccessScope
) => Promise<AdultAccessDecision>;

/** Explicit borrowed-client capability; legacy policies never run as a transaction fallback. */
export type AdultAccessTransactionPolicy = (
  tx: DrizzleDBOrTx,
  scope: AdultAccessScope
) => Promise<AdultAccessDecision>;
type PolicyEntry = {
  policy: AdultAccessPolicy;
  transactional?: AdultAccessTransactionPolicy;
};

const scopeSchema = z.object({
  userId: z.string().uuid(),
  organizationId: z.string().min(1).max(64),
  purpose: z.string().min(1).max(64),
  access: z.enum(['function', 'files']).optional(),
});
const decisionSchema = z.union([
  z.object({ allowed: z.literal(true) }),
  z.object({
    allowed: z.literal(false),
    reason: z.enum([
      'age_verification_required',
      'membership_required',
      'region_blocked',
      'not_configured',
    ]),
    requiredLevel: z.number().int().min(0).max(100).optional(),
  }),
]);

// Process-global: startup and route bundles load separate module instances.
const POLICY_KEY = Symbol.for('indigo.adultAccessPolicy');
const runtime = globalThis as typeof globalThis & {
  [POLICY_KEY]?: PolicyEntry;
};

/** Register the deployment's policy; returns a disposer for reloads and tests. */
export function setAdultAccessPolicy(
  policy: AdultAccessPolicy | undefined,
  transactional?: AdultAccessTransactionPolicy
): () => void {
  const entry = policy ? { policy, transactional } : undefined;
  runtime[POLICY_KEY] = entry;
  return () => {
    if (runtime[POLICY_KEY] === entry) runtime[POLICY_KEY] = undefined;
  };
}

export async function checkAdultAccess(
  value: AdultAccessScope,
  tx?: DrizzleDBOrTx
): Promise<AdultAccessDecision> {
  const scope = scopeSchema.parse(value);
  const entry = runtime[POLICY_KEY];
  if (!entry || (tx && ('$client' in tx || !entry.transactional)))
    return { allowed: false, reason: 'not_configured' };
  const answer =
    tx && entry.transactional
      ? await entry.transactional(tx, scope)
      : await entry.policy(scope);
  // Revocation during an asynchronous read must never return an old grant.
  const parsed = decisionSchema.safeParse(answer);
  return runtime[POLICY_KEY] === entry && parsed.success
    ? parsed.data
    : { allowed: false, reason: 'not_configured' };
}

const MESSAGES: Record<AdultAccessDenial, string> = {
  age_verification_required: 'Age verification is required for this content',
  membership_required: 'A membership is required for this content',
  region_blocked: 'This content is not available in your region',
  not_configured: 'Adult content access is not configured',
};

/**
 * Throws FORBIDDEN when adult content is not allowed. Every denial shares the
 * code so callers that hide forbidden items keep working; the message and
 * {@link checkAdultAccess} tell the reasons apart.
 */
export async function requireAdultAccess(
  scope: AdultAccessScope,
  tx?: DrizzleDBOrTx
): Promise<void> {
  const decision = await checkAdultAccess(scope, tx);
  if (decision.allowed) return;
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: MESSAGES[decision.reason],
  });
}
