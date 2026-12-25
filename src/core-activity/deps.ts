/**
 * core-activity dependency injection.
 *
 * Framework conventions (trpc, user table, db, audit) are imported directly.
 * Only project-specific cross-module dependencies are injected here.
 */
import { TRPCError } from '@trpc/server';

export interface ActivityDeps {
  /**
   * Resolve the active organization ID for the current user.
   * Returns the org ID or throws if the user has no org.
   */
  resolveOrgId: (
    activeOrganizationId: string | null,
    userId: string
  ) => Promise<string>;
}

const key = Symbol.for('indigo.activity.deps');
const runtime = globalThis as typeof globalThis & { [key]?: ActivityDeps };

export function setActivityDeps(deps: ActivityDeps): void {
  runtime[key] = deps;
}

export function getActivityDeps(): ActivityDeps {
  const deps = runtime[key];
  if (!deps) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message:
        'Activity dependencies not configured. Call setActivityDeps() at startup - see src/core-activity/deps.ts',
    });
  }
  return deps;
}
