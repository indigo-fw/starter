import {
  blockUserWrites,
  lockUserWriteFence,
  withUserErasureWrite,
} from './user-write-fence';
import { TRPCError } from '@trpc/server';
import { createHmac } from 'crypto';
import { and, asc, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm';

import {
  eraseAgeVerification,
  exportAgeVerification,
} from '@/core/lib/access/age-verification';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import {
  invalidateUserSessions,
  isSessionInvalidated,
} from '@/core/lib/auth/session-invalidation';
import { requireRecentSession } from '@/core/lib/auth/session-policy';
import { enqueueTemplateEmail } from '@/core/lib/email/queue';
import { logAudit } from '@/core/lib/infra/audit';
import { createLogger } from '@/core/lib/infra/logger';
import { runGuard, runHook } from '@/core/lib/module/module-hooks';
import {
  eraseSiteMemberships,
  exportSiteMemberships,
} from '@/core/lib/site/membership';
import { Policy } from '@/core/policy';
import { DEFAULT_LOCALE } from '@/lib/constants';
import type { DbClient, DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import {
  account,
  oauthAccessToken,
  oauthApplication,
  oauthConsent,
  session,
  user,
  verification,
} from '@/server/db/schema/auth';
import { invitation } from '@/server/db/schema/organization';
import { cmsUserPreferences } from '@/server/db/schema/user-preferences';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const logger = createLogger('GDPR');

/** Confirmation mailed to the erased address once the scrub has succeeded. */
export const GDPR_DELETION_TEMPLATE = 'gdpr-deletion';

export type AnonymizationMode = 'full' | 'pseudonymize';

function pseudonymize(userId: string): { name: string; email: string } {
  const secret = process.env.BETTER_AUTH_SECRET ?? 'indigo-default-secret';
  const hash = createHmac('sha256', secret).update(userId).digest('hex');
  return {
    name: `User-${hash.slice(0, 8)}`,
    email: `${hash.slice(0, 12)}@anon.local`,
  };
}

/** Check if a user record has been anonymized */
export function isAnonymized(userRecord: { email: string }): boolean {
  return (
    userRecord.email.endsWith('@gdpr.invalid') ||
    userRecord.email.endsWith('@anon.local')
  );
}

type StaffBrowser = {
  id: string;
  userId: string;
  token: string;
  resume: boolean;
};

async function authorizeErasureOperator(
  tx: DrizzleDBOrTx,
  adminId: string,
  browser: StaffBrowser
) {
  if (
    browser.userId !== adminId ||
    !browser.token ||
    !browser.id ||
    isImpersonation(browser)
  )
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Current staff browser required',
    });
  await lockUserWriteFence(tx, adminId);
  const [actor] = await tx
    .select({ role: user.role, banned: user.banned, guest: user.isAnonymous })
    .from(user)
    .where(eq(user.id, adminId))
    .limit(1)
    .for('share');
  if (
    !actor ||
    actor.banned ||
    actor.guest ||
    !Policy.for(actor.role).can('section.users')
  )
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Staff permission required',
    });
  const [active] = await tx
    .select({ id: session.id, createdAt: session.createdAt })
    .from(session)
    .where(
      and(
        eq(session.id, browser.id),
        eq(session.userId, adminId),
        eq(session.token, browser.token),
        gt(session.expiresAt, sql`(clock_timestamp() AT TIME ZONE 'UTC')`)
      )
    )
    .limit(1)
    .for('share');
  if (!active || isSessionInvalidated(adminId, active.createdAt))
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Current staff browser required',
    });
  await requireRecentSession(adminId, active.id, tx);
}

// The dashboard requests a fresh page explicitly. Never expose a name, address or ban reason.
export async function readPendingErasures(
  db: DrizzleDB,
  browser: StaffBrowser,
  after?: string
) {
  return db.transaction(async (tx) => {
    await authorizeErasureOperator(tx, browser.userId, browser);
    const rows = await tx
      .select({
        id: user.id,
        mode: userWriteFences.erasureMode,
        requestedAt: userWriteFences.blockedAt,
      })
      .from(userWriteFences)
      .innerJoin(user, eq(user.id, userWriteFences.userId))
      .where(
        and(
          isNotNull(userWriteFences.blockedAt),
          inArray(userWriteFences.erasureMode, ['full', 'pseudonymize']),
          sql`${user.email} NOT LIKE '%@gdpr.invalid' AND ${user.email} NOT LIKE '%@anon.local'`,
          after ? sql`${user.id}>${after}` : undefined
        )
      )
      .orderBy(asc(user.id))
      .limit(21);
    return {
      items: rows.slice(0, 20),
      next: rows.length > 20 ? rows[19]?.id : null,
    };
  });
}

/**
 * Anonymize a user's PII for GDPR compliance.
 * Deletes sessions + accounts, overwrites user PII, bans the account.
 *
 * Modes:
 * - 'full' (default): replaces PII with non-reversible placeholder data
 * - 'pseudonymize': replaces PII with HMAC-derived deterministic pseudonyms
 */
export async function anonymizeUser(
  db: DrizzleDB,
  userId: string,
  adminId?: string,
  mode: AnonymizationMode = 'full',
  authorization?: StaffBrowser | ((tx: DrizzleDBOrTx) => Promise<void>)
): Promise<void> {
  // 1. Validate: user exists, not already anonymized, and is not staff
  const [target] = await db
    .select({
      id: user.id,
      role: user.role,
      email: user.email,
      name: user.name,
      lang: user.lang,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);

  // TRPCErrors (not plain Error) so routers can pass refusals straight through
  // with the right status, and treat anything else as an internal failure
  // whose message must not reach the client.
  if (!target) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
  }

  if (isAnonymized(target)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'User has already been deleted',
    });
  }

  if (Policy.for(target.role).canAccessAdmin()) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Cannot anonymize a staff account',
    });
  }

  const checkTarget = async (tx: DrizzleDBOrTx) => {
    const [current] = await tx
      .select({
        role: user.role,
        email: user.email,
        verified: user.emailVerified,
      })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1)
      .for('update');
    if (
      !current ||
      current.email !== target.email ||
      Policy.for(current.role).canAccessAdmin()
    )
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Account changed during confirmation',
      });
    return current;
  };
  const self = typeof authorization === 'function' ? authorization : undefined;
  const staff = typeof authorization === 'object' ? authorization : undefined;
  if (adminId !== undefined ? !staff || adminId === userId : staff) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Invalid erasure authorization',
    });
  }
  await blockUserWrites(db, userId, {
    mode,
    mayResume: staff ? staff.resume : !self,
    ...(staff?.resume ? { requirePending: true } : {}),
    authorize: async (tx) => {
      await checkTarget(tx);
      if (staff && adminId !== undefined)
        await authorizeErasureOperator(tx, adminId, staff);
      if (self) await self(tx);
    },
  });
  await withUserErasureWrite(db, userId, async (tx) => {
    // Another retry may have completed after this request committed its fence.
    const current = await checkTarget(tx);
    await tx
      .update(user)
      .set({
        banned: true,
        banReason: 'Account erasure pending',
        banExpires: null,
        updatedAt: new Date(),
      })
      .where(eq(user.id, userId));
    await tx.delete(session).where(eq(session.userId, userId));
    await tx
      .delete(oauthAccessToken)
      .where(eq(oauthAccessToken.userId, userId));
    await tx.delete(oauthConsent).where(eq(oauthConsent.userId, userId));
    // The user row survives, so OAuth clients and invitations cannot rely on its delete cascade.
    await tx
      .delete(oauthApplication)
      .where(eq(oauthApplication.userId, userId));
    await tx
      .delete(verification)
      .where(
        and(
          eq(verification.value, userId),
          sql`${verification.identifier} LIKE 'reset-password:%'`
        )
      );
    await tx
      .delete(invitation)
      .where(
        or(
          eq(invitation.inviterId, userId),
          current.verified ? eq(invitation.email, current.email) : undefined
        )
      );
  });
  invalidateUserSessions(userId);

  // 2. Run pre-delete hooks (e.g. cancel subscriptions)
  try {
    await runHook('user.beforeDelete', userId);
  } catch (err) {
    logger.warn('user.beforeDelete hook failed', {
      userId,
      error: String(err),
    });
  }

  // 3. Let every installed module erase its own record of this person BEFORE
  //    anything is destroyed. runGuard (not runHook) so a failing scrubber
  //    aborts here — retryable, with the user row still intact — instead of
  //    reporting success while module-owned PII survives.
  // Archive scrubbers need intact ownership parents and must not depend on module registration order.
  await runGuard('user.anonymize.prepare', userId);
  await runGuard('user.anonymize', userId);

  await withUserErasureWrite(db, userId, async (tx) => {
    // The row lock admits only one finalizer, audit entry and confirmation.
    await checkTarget(tx);
    // 5. Delete all accounts (credentials, OAuth tokens)
    await tx.delete(account).where(eq(account.userId, userId));
    await eraseAgeVerification(tx, userId);
    await eraseSiteMemberships(tx, userId);
    // Erasure retains a pseudonymous user row, so the preference foreign key never cascades.
    await tx
      .delete(cmsUserPreferences)
      .where(eq(cmsUserPreferences.userId, userId));

    // 6. Overwrite user PII based on mode
    if (mode === 'pseudonymize') {
      const pseudo = pseudonymize(userId);
      await tx
        .update(user)
        .set({
          name: pseudo.name,
          email: pseudo.email,
          image: null,
          lastIp: null,
          country: null,
          state: null,
          timezone: null,
          lang: null,
          preferredCurrency: null,
          identityOrigin: null,
          isAnonymous: null,
          registeredAt: null,
          registrationId: null,
          banExpires: null,
          banned: true,
          banReason: 'GDPR pseudonymization',
          emailVerified: false,
          updatedAt: new Date(),
        })
        .where(eq(user.id, userId));
    } else {
      await tx
        .update(user)
        .set({
          name: 'deleted_user',
          email: `deleted-${userId}@gdpr.invalid`,
          image: null,
          lastIp: null,
          country: null,
          state: null,
          timezone: null,
          lang: null,
          preferredCurrency: null,
          identityOrigin: null,
          isAnonymous: null,
          registeredAt: null,
          registrationId: null,
          banExpires: null,
          banned: true,
          banReason: 'GDPR deletion',
          emailVerified: false,
          updatedAt: new Date(),
        })
        .where(eq(user.id, userId));
    }
  });

  // 7. Confirm to the person (GDPR Art. 12(3)). Sent only now, so a scrub that
  //    failed halfway never produces a false "you are erased" mail, but to the
  //    address captured in step 1 — the row now holds a placeholder the queue
  //    refuses, and the queue checks only the address it is handed, never the
  //    user row. Best-effort: a mail problem must not undo a completed erasure.
  try {
    await enqueueTemplateEmail(
      target.email,
      GDPR_DELETION_TEMPLATE,
      { userName: target.name ?? '' },
      target.lang ?? DEFAULT_LOCALE
    );
  } catch (err) {
    logger.warn('Failed to enqueue GDPR deletion confirmation', {
      userId,
      error: String(err),
    });
  }

  // 8. Audit log
  logAudit({
    db,
    userId: adminId ?? userId,
    action: mode === 'pseudonymize' ? 'gdpr_pseudonymize' : 'gdpr_anonymize',
    entityType: 'user',
    entityId: userId,
    metadata: { mode, self_service: !adminId },
  });
}

/**
 * Export all user data as a JSON object for GDPR data portability.
 */
export async function exportUserData(
  db: DbClient,
  userId: string
): Promise<Record<string, unknown>> {
  const [userData] = await db
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      lang: user.lang,
      country: user.country,
      identityOrigin: user.identityOrigin,
      isAnonymous: user.isAnonymous,
      registeredAt: user.registeredAt,
      registrationId: user.registrationId,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);

  if (!userData) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
  }

  // Collect audit log entries for this user
  const auditEntries = await db
    .select()
    .from(cmsAuditLog)
    .where(eq(cmsAuditLog.userId, userId))
    .limit(1000);

  const [preferences] = await db
    .select({ data: cmsUserPreferences.data })
    .from(cmsUserPreferences)
    .where(eq(cmsUserPreferences.userId, userId))
    .limit(1);
  const bundle: Record<string, unknown> = {
    user: userData,
    preferences: preferences?.data ?? {},
    auditLog: auditEntries,
    ageVerification: await exportAgeVerification(db, userId),
    siteMemberships: await exportSiteMemberships(db, userId),
  };

  // Let each installed module add what IT knows about this person — support
  // tickets, comments, orders, chat history. Core cannot see module tables, so
  // without this the export silently omits most of the user's data. A guard,
  // not a fire-and-forget hook: a failing exporter must not produce a bundle
  // that looks complete.
  await runGuard('user.export', userId, bundle);

  return { ...bundle, exportedAt: new Date().toISOString() };
}
