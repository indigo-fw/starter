import { getEmailDeps } from './deps';
import { listUnsubscribeHeaders, verifyEmailToken } from './email-token';
import { verifyJWT } from 'better-auth/crypto';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { getScope } from '@/core/lib/infra/scope';
import { currentSite, sitesEnabled } from '@/core/lib/site/registry';
import { db } from '@/server/db';
import { user, verification } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';
import { cmsUserPreferences as preferences } from '@/server/db/schema/user-preferences';

// Resolve the current account and its preferences in a single database snapshot.
// Returning null cancels delivery. Database errors must reach the retry policy.
export async function deliveryRevision(
  userId: string,
  channel: string,
  to: string
) {
  if (
    !userId ||
    userId.length > 200 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/.test(channel) ||
    !to ||
    /[\s,;<>]/.test(to)
  )
    return null;
  const [owner] = await db
    .select({
      registrationId: user.registrationId,
      data: preferences.data,
      hasPrefs: preferences.userId,
    })
    .from(user)
    .leftJoin(preferences, eq(user.id, preferences.userId))
    .where(
      and(
        eq(user.id, userId),
        eq(user.email, to),
        eq(user.emailVerified, true),
        eq(user.banned, false),
        sql`${user.isAnonymous} is not true`,
        userWritableCondition(userId)
      )
    )
    .limit(1);
  if (!owner) return null;
  const prefs = owner.hasPrefs ? owner.data : {};
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return null;
  const data = prefs as Record<string, unknown>;
  const channels = data.emailChannels;
  if (channels !== undefined) {
    if (!channels || typeof channels !== 'object' || Array.isArray(channels))
      return null;
    if (
      Object.hasOwn(channels, channel) &&
      (channels as Record<string, unknown>)[channel] !== true
    )
      return null;
  }
  const versions = data.emailChannelRevisions;
  let channelRevision: string | undefined;
  if (versions !== undefined) {
    if (!versions || typeof versions !== 'object' || Array.isArray(versions))
      return null;
    if (Object.hasOwn(versions, channel)) {
      const current = (versions as Record<string, unknown>)[channel];
      if (
        typeof current !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          current
        )
      )
        return null;
      channelRevision = current;
    }
  }
  const policy = getEmailDeps().bulkConsentRevision;
  const revision = policy
    ? policy({
        userId,
        channel,
        email: to,
        registrationId: owner.registrationId,
        preferences: data,
      })
    : 'core-opt-out';
  if (typeof revision !== 'string' || !revision) return null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        getScope(),
        userId,
        owner.registrationId,
        to,
        channel,
        revision,
        // Preserve the old job binding for channels with no intervening preference writes.
        ...(channelRevision ? [channelRevision] : []),
      ])
    )
    .digest('hex');
}

// A proof establishes the owner, not the brand. Re-evaluate the registered
// origin in the restored job scope on every retry, including after site removal.
function scopedLink(value: unknown): URL | null {
  if (
    typeof value !== 'string' ||
    value.length > 8192 ||
    /[\s\\#]/.test(value) ||
    !URL.canParse(value)
  )
    return null;
  const url = new URL(value);
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    return null;
  if (sitesEnabled()) {
    if (!currentSite()?.origins.includes(url.origin)) return null;
  } else {
    const base = process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL;
    if (
      getScope() ||
      !base ||
      !URL.canParse(base) ||
      new URL(base).origin !== url.origin
    )
      return null;
  }
  return url;
}

// A consent revision alone cannot prove a queued one-click link still
// belongs to this user, channel and sending site.
export function currentUnsubscribeLink(
  userId: string,
  channel: string,
  headers: Record<string, string>
): string | null {
  const wrapped = headers['List-Unsubscribe'];
  if (typeof wrapped !== 'string' || wrapped.length > 8194) return null;
  const value = wrapped.slice(1, -1);
  const url = scopedLink(value);
  if (!url) return null;
  const token = url.searchParams.get('token');
  if (
    !token ||
    token.length > 2048 ||
    value !==
      url.origin + '/api/email/unsubscribe?token=' + encodeURIComponent(token)
  )
    return null;
  const canonical = listUnsubscribeHeaders(value);
  if (
    Object.entries(canonical).some(
      ([key, expected]) => headers[key] !== expected
    )
  )
    return null;
  const proof = verifyEmailToken(token);
  return proof?.uid === userId && proof.scope === channel ? value : null;
}

function accountLink(value: unknown, reset: boolean): URL | null {
  const url = scopedLink(value);
  if (!url) return null;
  for (const key of url.searchParams.keys()) {
    if (key !== 'callbackURL' && (reset || key !== 'token')) return null;
  }
  const callbacks = url.searchParams.getAll('callbackURL');
  if (callbacks.length > 1) return null;
  const callback = callbacks[0];
  if (callback) {
    if (
      (!callback.startsWith('/') && !callback.startsWith(url.origin + '/')) ||
      callback.startsWith('//') ||
      callback.includes('\\') ||
      /[\p{Cc}]/u.test(callback) ||
      !URL.canParse(callback, url.origin) ||
      new URL(callback, url.origin).origin !== url.origin
    )
      return null;
  }
  return url;
}

/** Recheck the post-commit owner and current proof immediately before every dispatch. */
export async function accountDeliveryAllowed(
  id: string,
  to: string,
  template?: string,
  vars?: Record<string, string>,
  ownerOrganizationId?: string
) {
  if (
    (ownerOrganizationId !== undefined &&
      (typeof ownerOrganizationId !== 'string' ||
        !ownerOrganizationId ||
        ownerOrganizationId.length > 200)) ||
    typeof id !== 'string' ||
    !id ||
    id.length > 200 ||
    typeof to !== 'string' ||
    !to ||
    /[\s,;<>]/.test(to)
  )
    return false;
  if (ownerOrganizationId !== undefined) {
    const trial = template === 'trial-ending';
    if (
      !trial &&
      template !== 'subscription-expiring' &&
      template !== 'subscription-expired' &&
      template !== 'subscription-canceled' &&
      template !== 'renewal-failed' &&
      template !== 'renewal-suspended' &&
      template !== 'renewal-card-needed'
    )
      return false;
    const value = trial ? vars?.pricingUrl : vars?.billingUrl;
    const url = scopedLink(value);
    // Compare the exact generated link before dispatch, including on delayed jobs.
    if (
      !url ||
      value !== url.origin + (trial ? '/pricing' : '/account/billing')
    )
      return false;
    if (
      url.protocol !== 'https:' &&
      (process.env.NODE_ENV === 'production' ||
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
      return false;
  }
  const reset = template === 'password-reset',
    verify = template === 'verify-email';
  let proof;
  if (reset || verify) {
    const url = accountLink(reset ? vars?.resetUrl : vars?.verifyUrl, reset);
    if (!url) return false;
    if (reset) {
      const token =
        /^\/api\/auth\/reset-password\/([a-zA-Z0-9_-]{1,256})$/.exec(
          url.pathname
        )?.[1];
      if (!token) return false;
      proof = sql`(SELECT count(*)=1 AND bool_and(${verification.value}=${id} AND ${verification.expiresAt}>(clock_timestamp() AT TIME ZONE 'UTC')) FROM ${verification} WHERE ${verification.identifier}=${'reset-password:' + token})`;
    } else {
      const secret = process.env.BETTER_AUTH_SECRET;
      const tokens = url.searchParams.getAll('token');
      if (
        !secret ||
        tokens.length !== 1 ||
        !tokens[0] ||
        url.pathname !== '/api/auth/verify-email'
      )
        return false;
      const claims = await verifyJWT<{
        email?: unknown;
        ownerId?: unknown;
        exp?: unknown;
        updateTo?: unknown;
      }>(tokens[0], secret);
      if (
        !claims ||
        claims.ownerId !== id ||
        claims.email !== to.toLowerCase() ||
        claims.updateTo !== undefined ||
        typeof claims.exp !== 'number' ||
        claims.exp * 1000 <= Date.now()
      )
        return false;
    }
  }
  const [owner] = await db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.id, id),
        eq(user.email, to),
        eq(user.banned, false),
        sql`${user.isAnonymous} is not true`,
        userWritableCondition(id),
        reset ? undefined : eq(user.emailVerified, !verify),
        ownerOrganizationId
          ? sql`exists(select 1 from ${member} where ${member.userId}=${user.id} and ${member.organizationId}=${ownerOrganizationId} and ${member.role}='owner')`
          : undefined,
        proof
      )
    )
    .limit(1);
  return !!owner;
}
