import { getEntitlementSubscription } from './subscription-access';
import { TRPCError } from '@trpc/server';

import type {
  PlanDefinition,
  PlanFeatures,
} from '@/core-subscriptions/types/billing';
import { isGatedFeature } from '@/core/lib/module/gated-features';
import type { DrizzleDBOrTx } from '@/server/db';

export interface FeatureCheckResult {
  allowed: boolean;
  limit: unknown;
  current?: unknown;
  message?: string;
}

// ─── Plan resolver (set once by the project at startup) ─────────────────────

interface PlanResolver {
  getPlan: (id: string) => PlanDefinition | undefined;
  getFreePlan: () => PlanDefinition;
  /** Explicit project opt-in for feature-only observed/promotional access, never payment or grant authority. */
  getFeatureEntitlement?: (
    orgId: string,
    options?: { tx: DrizzleDBOrTx; lock?: boolean; now?: Date }
  ) => Promise<{ planId: string } | null>;
}

// Match the deployment-wide dependency registry across startup and route bundles.
const runtime = globalThis as typeof globalThis & {
  __indigoPlanResolver?: PlanResolver;
};

/**
 * Register the project's plan lookup functions.
 * Call once at app startup (e.g., in server.ts or a top-level import).
 */
export function setPlanResolver(resolver: PlanResolver): void {
  runtime.__indigoPlanResolver = Object.freeze({ ...resolver });
}

function resolver(): PlanResolver {
  if (!runtime.__indigoPlanResolver) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message:
        'Plan resolver not configured. Call setPlanResolver() at startup: see core-subscriptions/lib/feature-gate.ts',
    });
  }
  return runtime.__indigoPlanResolver;
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Get the PlanFeatures for an organization based on its current subscription.
 * Returns free plan features if no active subscription.
 */
export async function getPlanFeatures(
  orgId: string,
  options?: { tx: DrizzleDBOrTx; lock?: boolean; now?: Date }
): Promise<PlanFeatures> {
  if (options && '$client' in options.tx)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Feature access requires a borrowed transaction',
    });
  const { getPlan, getFreePlan, getFeatureEntitlement } = resolver();
  if (getFeatureEntitlement) {
    const access = await getFeatureEntitlement(orgId, options);
    return access
      ? (getPlan(access.planId)?.features ?? getFreePlan().features)
      : getFreePlan().features;
  }
  const sub = options
    ? await getEntitlementSubscription(orgId, options.now ?? new Date(), {
        tx: options.tx,
        lock: options.lock,
      })
    : await getEntitlementSubscription(orgId);
  if (!sub) {
    return getFreePlan().features;
  }

  const plan = getPlan(sub.planId);
  return plan?.features ?? getFreePlan().features;
}

/**
 * Check if a feature is available for an organization.
 *
 * For numeric limits: pass `currentValue` to compare against the limit.
 * For boolean flags: checks if the feature is truthy.
 */
export async function checkFeature(
  orgId: string,
  feature: keyof PlanFeatures,
  currentValue?: number
): Promise<FeatureCheckResult> {
  const features = await getPlanFeatures(orgId);
  const limit = features[feature];

  // Boolean feature
  if (typeof limit === 'boolean') {
    return {
      allowed: limit,
      limit,
      message: limit
        ? undefined
        : `${String(feature)} is not available on your current plan`,
    };
  }

  // Numeric limit
  if (typeof limit === 'number' && currentValue !== undefined) {
    const allowed = currentValue < limit;
    return {
      allowed,
      limit,
      current: currentValue,
      message: allowed
        ? undefined
        : `You have reached the limit of ${limit} for ${String(feature)} on your current plan`,
    };
  }

  // A declared gated feature is granted only by a plan that names it.
  if (limit === undefined && isGatedFeature(String(feature))) {
    return {
      allowed: false,
      limit,
      message: `${String(feature)} is not enabled on your current plan`,
    };
  }

  // Unknown feature type — allow by default
  return { allowed: true, limit };
}

/**
 * Require a feature to be available, or throw a FORBIDDEN TRPCError.
 */
export async function requireFeature(
  orgId: string,
  feature: keyof PlanFeatures,
  currentValue?: number
): Promise<void> {
  const result = await checkFeature(orgId, feature, currentValue);
  if (!result.allowed) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message:
        result.message ??
        `Feature ${String(feature)} is not available on your current plan`,
    });
  }
}
