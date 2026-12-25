import type { GuestHistorySession } from './guest-history';
import { isSessionInvalidated } from './session-invalidation';
import type { GenericEndpointContext } from '@better-auth/core';
import { APIError } from 'better-auth/api';
import { and, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { Role } from '@/core/policy';
import { type DrizzleDBOrTx, db } from '@/server/db';
import * as schema from '@/server/db/schema';

export function guestDenied(): never {
  throw new APIError('FORBIDDEN', {
    message: 'This guest session cannot be used for this action.',
  });
}

// Prove possession of the actual signed session token. Never trust a cached user, request ID or role.
export async function browserIdentity(ctx: GenericEndpointContext) {
  const name = ctx.context.authCookies.sessionToken.name;
  const raw =
    ctx.headers?.get('cookie') ?? ctx.request?.headers.get('cookie') ?? '';
  const count = raw
    .split(';')
    .filter((part) => part.trimStart().startsWith(name + '=')).length;
  if (!count) return null;
  if (count !== 1) guestDenied();
  const token = await ctx.getSignedCookie(name, ctx.context.secret);
  if (!token) guestDenied();
  const [row] = await db
    .select({
      userId: schema.user.id,
      sessionId: schema.session.id,
      activeOrganizationId: schema.session.activeOrganizationId,
      anonymous: schema.user.isAnonymous,
      created: schema.session.createdAt,
    })
    .from(schema.session)
    .innerJoin(schema.user, eq(schema.user.id, schema.session.userId))
    .where(
      and(
        eq(schema.session.token, token),
        gt(schema.session.expiresAt, new Date())
      )
    )
    .limit(1);
  if (!row || isSessionInvalidated(row.userId, row.created)) guestDenied();
  return row;
}
export type GuestBrowser = NonNullable<
  Awaited<ReturnType<typeof browserIdentity>>
>;

const uuid = z.string().uuid();

/**
 * The personal workspace of a guest, proven in the caller's transaction: a live session that
 * staff did not borrow, an ordinary account that never registered and owns exactly one
 * workspace. Null refuses. The project decides about hosts and about imported accounts, so it
 * wraps this in its own GuestHistoryPolicy.
 */
export async function guestSessionOwner(
  tx: DrizzleDBOrTx,
  scope: Pick<
    GuestHistorySession,
    'userId' | 'sessionId' | 'activeOrganizationId'
  >
): Promise<{ organizationId: string; origin: string | null } | null> {
  if (
    !uuid.safeParse(scope.userId).success ||
    !uuid.safeParse(scope.sessionId).success
  )
    return null;
  const [session] = await tx.execute<{
    created: Date | string;
    source: string | null;
    org: string | null;
  }>(sql`SELECT s.created_at AS created,s.active_organization_id AS org,u.identity_origin AS source
   FROM session s JOIN "user" u ON u.id=s.user_id WHERE s.id=${scope.sessionId} AND u.id=${scope.userId} AND s.expires_at>clock_timestamp()
   AND (to_jsonb(s)->>'impersonated_by') IS NULL AND (to_jsonb(s)->>'impersonatedBy') IS NULL
   AND NOT COALESCE(u.banned,false) AND COALESCE(u.role,${Role.USER})=${Role.USER}
   AND u.is_anonymous AND u.registered_at IS NULL AND u.registration_id IS NULL AND ${userWritableCondition(sql`u.id`)}
   FOR SHARE OF s,u`);
  if (
    !session ||
    session.org !== scope.activeOrganizationId ||
    isSessionInvalidated(scope.userId, session.created)
  )
    return null;
  const members = await tx.execute<{ org: string; role: string }>(
    sql`SELECT organization_id AS org,role FROM member WHERE user_id=${scope.userId} ORDER BY id LIMIT 2 FOR SHARE`
  );
  const personal = members[0];
  if (
    members.length !== 1 ||
    !personal ||
    personal.role !== 'owner' ||
    !uuid.safeParse(personal.org).success ||
    (session.org !== null && personal.org !== session.org)
  )
    return null;
  return { organizationId: personal.org, origin: session.source };
}

// Presentation only. Conversion always rechecks the signed browser, owner and lifecycle in its own transaction.
export async function showsGuestRegistration(
  current: { user: { id: string; emailVerified: boolean } } | null
) {
  if (!current || current.user.emailVerified) return false;
  const [owner] = await db
    .select({ anonymous: schema.user.isAnonymous })
    .from(schema.user)
    .where(eq(schema.user.id, current.user.id))
    .limit(1);
  return owner?.anonymous === true;
}
