import { TRPCError } from '@trpc/server';

import { registerMemoryStat } from '@/core/lib/infra/memory-stats';

/**
 * Plan feature keys that must be declared by a plan before they are granted.
 *
 * The feature gate allows unknown keys by default so a project never has to
 * enumerate every framework feature in its plans. An optional module that
 * sells its own capability declares its key here instead: installing the
 * module then enables nothing until a plan explicitly sets the key, so a
 * free plan cannot inherit a paid add-on by omission.
 */
const MAX_GATED_FEATURES = 256;
// Process-global: startup and route bundles load separate module instances,
// and a bundle that never ran the add-on's register must still deny its key.
const GATED_KEY = Symbol.for('indigo.gatedFeatures');
const runtime = globalThis as typeof globalThis & {
  [GATED_KEY]?: Set<string>;
};
const gated = (runtime[GATED_KEY] ??= new Set<string>());

/** Returns a disposer so a module reload or test can withdraw its declaration. */
export function declareGatedFeature(feature: string): () => void {
  if (!gated.has(feature)) {
    if (gated.size >= MAX_GATED_FEATURES)
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Too many gated plan features',
      });
    gated.add(feature);
  }
  return () => {
    gated.delete(feature);
  };
}

export function isGatedFeature(feature: string): boolean {
  return gated.has(feature);
}

registerMemoryStat('module.gatedFeatures', () => gated.size);
