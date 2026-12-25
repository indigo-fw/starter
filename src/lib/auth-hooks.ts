/**
 * Per-signup lifecycle, separated from `auth.ts` so it is directly
 * unit-testable without having to mock the `better-auth` package surface.
 *
 * `auth.ts` calls this once from Better Auth's `databaseHooks.user.create.after`.
 *
 * Steps (order matters):
 *  1. Create a personal organization + owner membership + billing profile.
 *     On failure, `orgId` stays null so downstream hooks know not to scope.
 *  2. Fire the `user.created` hook — modules register handlers in their deps
 *     files to do per-signup work (link orphaned guest rows, grant reverse
 *     trial, etc.) without `auth.ts` hard-importing their schemas.
 *  3. Fire-and-forget email-list sync (verification email serves as welcome).
 *
 * Hook errors are caught + logged — they never fail the signup.
 */
import { syncSubscriber } from '@/core/lib/email-list/index';
import { createLogger } from '@/core/lib/infra/logger';
import { runHook } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';
import {
  member,
  organization as organizationTable,
} from '@/server/db/schema/organization';

const log = createLogger('auth-hooks');

export async function handleUserCreated(user: {
  id: string;
  email: string;
  name?: string | null;
}): Promise<{ orgId: string | null }> {
  // 1) Personal org + billing profile. Always runs — even in B2C mode the
  // billing module needs an org owner.
  let orgId: string | null = null;
  try {
    // Never derive a public workspace slug from a customer's name, email or account ID.
    orgId = await db.transaction(async (tx) => {
      const id = crypto.randomUUID();
      const createdAt = new Date();
      await tx.insert(organizationTable).values({
        id,
        name: 'Personal workspace',
        slug: 'personal-' + id,
        createdAt,
      });
      await tx.insert(member).values({
        id: crypto.randomUUID(),
        organizationId: id,
        userId: user.id,
        role: 'owner',
        createdAt,
      });
      return id;
    });
    // Billing profile (and any other per-org module setup) via the hook —
    // this file never imports module schemas.
    await runHook('org.created', orgId, user.name ?? user.email, {
      personalOwnerId: user.id,
    });

    log.info('Personal org created', { userId: user.id, orgId });
  } catch (err: unknown) {
    log.error('Failed to create personal org', {
      errorType: err instanceof Error ? err.name : 'unknown',
    });
    orgId = null;
  }

  // 2) Module hooks. Errors here never break signup.
  await runHook(
    'user.created',
    { id: user.id, email: user.email, name: user.name ?? null },
    orgId
  ).catch((err: unknown) => {
    log.warn('user.created hook failed', {
      userId: user.id,
      error: String(err),
    });
  });

  // 3) Email-list sync (fire-and-forget). Verification email = welcome.
  syncSubscriber(user.email, {
    firstName: user.name ?? undefined,
    tags: ['registered'],
  });

  return { orgId };
}
