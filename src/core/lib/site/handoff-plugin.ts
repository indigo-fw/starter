import { ensureSiteMembership } from './membership';
import {
  type RegisteredSite,
  safeReturnPath,
  siteById,
  siteForHost,
  sitesEnabled,
} from './registry';
import type { BetterAuthPlugin } from 'better-auth';
import { createAuthEndpoint, getSessionFromCtx } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { and, eq, gt } from 'drizzle-orm';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import { handoffDecision } from '@/core/lib/auth/session-policy';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';
import {
  user as accounts,
  session as sessions,
  verification,
} from '@/server/db/schema/auth';

/**
 * Sign-in handoff between registered sites of one deployment.
 *
 * 1. start (on the target site): sets a signed, short-lived state cookie in
 *    this browser and redirects to the source site's authorize endpoint.
 * 2. authorize (on the source site): if the customer is signed in there,
 *    stores a one-use code bound to the source session, both sites and state, valid
 *    for 60 seconds, and redirects back to the target's callback.
 * 3. callback (on the target site): requires the state cookie from step 1, so
 *    a code planted in another browser is useless (no login CSRF); consumes
 *    the code atomically, creates a new local session and returns to the
 *    relative path kept in the cookie, never one taken from the URL.
 *
 * Only registered sites take part, so a partner deployment can never be a
 * source or target. No session token ever appears in a URL.
 */
const logger = createLogger('site-handoff');
const COOKIE = 'indigo_site_handoff';
const STATE_TTL_SECONDS = 300;
const CODE_TTL_MS = 60_000;
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const pendingSchema = z.object({
  state: tokenSchema,
  source: z.string().max(40),
  target: z.string().max(40),
  targetOrigin: z.string().max(200),
  returnPath: z.string().max(512),
});
const codeValueSchema = z.object({
  userId: z.string().min(1).max(64),
  sourceSessionId: z.string().min(1).max(200),
  source: z.string().max(40),
  target: z.string().max(40),
  targetOrigin: z.string().max(200),
  state: z.string().length(64),
});

const newToken = () => randomBytes(32).toString('base64url');
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A sign-out or erasure after authorization must also stop a pending handoff. */
async function activeSource(userId: string, sessionId: string) {
  const [record] = await db
    .select({ createdAt: sessions.createdAt })
    .from(sessions)
    .innerJoin(accounts, eq(accounts.id, sessions.userId))
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.userId, userId),
        gt(sessions.expiresAt, new Date()),
        eq(accounts.banned, false),
        userWritableCondition(userId)
      )
    )
    .limit(1);
  return !!record && !isSessionInvalidated(userId, record.createdAt);
}

interface EndpointContext {
  request?: Request;
  headers?: Headers;
}
function requestHost(ctx: EndpointContext): string | null {
  return (
    ctx.request?.headers.get('host') ??
    ctx.headers?.get('host') ??
    (ctx.request ? new URL(ctx.request.url).host : null)
  );
}
function currentSite(ctx: EndpointContext): RegisteredSite | undefined {
  const host = requestHost(ctx)?.toLowerCase();
  const site = sitesEnabled() ? siteForHost(host) : undefined;
  // Browser cookies are host-only. A secondary registered host must finish on itself.
  const origin = site?.origins.find((value) => new URL(value).host === host);
  return site && origin ? { ...site, origin } : undefined;
}

export function siteHandoff() {
  return {
    id: 'site-handoff',
    endpoints: {
      siteHandoffStart: createAuthEndpoint(
        '/site-handoff/start',
        {
          method: 'GET',
          query: z.object({
            source: z.string().max(40),
            return: z.string().max(512).optional(),
          }),
        },
        async (ctx) => {
          const target = currentSite(ctx);
          const source = siteById(ctx.query.source);
          const returnPath = safeReturnPath(ctx.query.return);
          if (!target || !source || source.id === target.id || !returnPath)
            throw ctx.error('BAD_REQUEST', { message: 'Invalid site handoff' });
          const state = newToken();
          await ctx.setSignedCookie(
            COOKIE,
            JSON.stringify({
              state,
              source: source.id,
              target: target.id,
              targetOrigin: target.origin,
              returnPath,
            }),
            ctx.context.secret,
            {
              httpOnly: true,
              sameSite: 'lax',
              secure: target.origin.startsWith('https:'),
              path: ctx.context.options.basePath ?? '/api/auth',
              maxAge: STATE_TTL_SECONDS,
            }
          );
          const url = new URL(
            (ctx.context.options.basePath ?? '/api/auth') +
              '/site-handoff/authorize',
            source.origin
          );
          url.searchParams.set('target', target.id);
          url.searchParams.set('targetOrigin', target.origin);
          url.searchParams.set('state', state);
          throw ctx.redirect(url.toString());
        }
      ),

      siteHandoffAuthorize: createAuthEndpoint(
        '/site-handoff/authorize',
        {
          method: 'GET',
          query: z.object({
            target: z.string().max(40),
            targetOrigin: z.string().max(200),
            state: z.string().max(64),
          }),
        },
        async (ctx) => {
          const source = currentSite(ctx);
          const target = siteById(ctx.query.target);
          if (
            !source ||
            !target ||
            source.id === target.id ||
            !target.origins.includes(ctx.query.targetOrigin) ||
            !tokenSchema.safeParse(ctx.query.state).success
          )
            throw ctx.error('BAD_REQUEST', { message: 'Invalid site handoff' });
          const callback = new URL(
            (ctx.context.options.basePath ?? '/api/auth') +
              '/site-handoff/callback',
            ctx.query.targetOrigin
          );
          callback.searchParams.set('state', ctx.query.state);
          // Read the database session, not the cookie cache, so a revoked,
          // banned or erased account cannot mint a code inside the cache window.
          const session = await getSessionFromCtx(ctx, {
            disableCookieCache: true,
          });
          const user = session?.user as
            { id: string; banned?: boolean | null } | undefined;
          if (
            !session ||
            !user ||
            user.banned ||
            session.session.userId !== user.id ||
            isImpersonation(session.session) ||
            !(await activeSource(user.id, session.session.id))
          ) {
            callback.searchParams.set('error', 'login_required');
            throw ctx.redirect(callback.toString());
          }
          const code = newToken();
          await db.insert(verification).values({
            id: crypto.randomUUID(),
            identifier: 'site-handoff:' + digest(code),
            value: JSON.stringify({
              userId: user.id,
              sourceSessionId: session.session.id,
              source: source.id,
              target: target.id,
              targetOrigin: ctx.query.targetOrigin,
              state: digest(ctx.query.state),
            }),
            expiresAt: new Date(Date.now() + CODE_TTL_MS),
          });
          callback.searchParams.set('code', code);
          throw ctx.redirect(callback.toString());
        }
      ),

      siteHandoffCallback: createAuthEndpoint(
        '/site-handoff/callback',
        {
          method: 'GET',
          query: z.object({
            state: z.string().max(64),
            code: z.string().max(64).optional(),
            error: z.string().max(40).optional(),
          }),
        },
        async (ctx) => {
          const target = currentSite(ctx);
          if (!target)
            throw ctx.error('BAD_REQUEST', { message: 'Invalid site handoff' });
          const basePath = ctx.context.options.basePath ?? '/api/auth';
          const stored = await ctx.getSignedCookie(COOKIE, ctx.context.secret);
          // The state cookie is single use whatever the outcome.
          ctx.setCookie(COOKIE, '', {
            httpOnly: true,
            sameSite: 'lax',
            secure: target.origin.startsWith('https:'),
            path: basePath,
            maxAge: 0,
          });
          let pending: z.infer<typeof pendingSchema> | null = null;
          try {
            const parsed = pendingSchema.safeParse(
              typeof stored === 'string' ? JSON.parse(stored) : null
            );
            pending = parsed.success ? parsed.data : null;
          } catch {
            pending = null;
          }
          const back = (reason?: string) => {
            const path = (pending && safeReturnPath(pending.returnPath)) ?? '/';
            const url = new URL(reason ? '/login' : path, target.origin);
            if (reason) {
              url.searchParams.set('site_handoff', reason);
              // A missing or mismatched state cannot choose the next login destination.
              if (reason !== 'invalid_state')
                url.searchParams.set('callbackUrl', path);
            }
            return ctx.redirect(url.toString());
          };
          if (
            !pending ||
            pending.target !== target.id ||
            pending.targetOrigin !== target.origin ||
            !sameText(pending.state, ctx.query.state)
          )
            throw back('invalid_state');
          if (ctx.query.error || !ctx.query.code) throw back('login_required');
          if (!tokenSchema.safeParse(ctx.query.code).success)
            throw back('invalid');
          const [row] = await db
            .delete(verification)
            .where(
              eq(
                verification.identifier,
                'site-handoff:' + digest(ctx.query.code)
              )
            )
            .returning();
          if (!row || row.expiresAt.getTime() <= Date.now())
            throw back('expired');
          let value: z.infer<typeof codeValueSchema>;
          try {
            value = codeValueSchema.parse(JSON.parse(row.value));
          } catch {
            throw back('invalid');
          }
          if (
            value.target !== target.id ||
            value.targetOrigin !== target.origin ||
            value.source !== pending.source ||
            !sameText(value.state, digest(ctx.query.state))
          )
            throw back('invalid');
          if (!(await activeSource(value.userId, value.sourceSessionId)))
            throw back('unavailable');
          const current = await getSessionFromCtx(ctx, {
            disableCookieCache: true,
            disableRefresh: true,
          });
          if (
            current &&
            (current.user.id !== value.userId ||
              current.session.userId !== value.userId ||
              isImpersonation(current.session))
          )
            throw back('unavailable');
          const user = (await ctx.context.internalAdapter.findUserById(
            value.userId
          )) as
            | ({ id: string; banned?: boolean | null } & Record<
                string,
                unknown
              >)
            | null;
          if (!user || user.banned) throw back('unavailable');
          let session: Awaited<
            ReturnType<typeof ctx.context.internalAdapter.createSession>
          >;
          try {
            session = await ctx.context.internalAdapter.createSession(user.id);
          } catch {
            logger.warn('Site handoff session refused', { site: target.id });
            throw back('unavailable');
          }
          if (!session) throw back('unavailable');
          // Session hooks can race a source sign-out. Do not release a cookie if it lost authority.
          let released = false;
          let challenge: URL | undefined;
          try {
            const decision = await handoffDecision(
              user.id,
              session.id,
              pending.returnPath
            );
            if (decision === 'deny') throw back('unavailable');
            if (typeof decision === 'object') {
              challenge = new URL(decision.challenge, target.origin);
              if (
                !decision.challenge.startsWith('/') ||
                challenge.origin !== target.origin
              )
                throw back('unavailable');
            }
            if (
              row.expiresAt.getTime() <= Date.now() ||
              session.userId !== value.userId ||
              !(await activeSource(value.userId, value.sourceSessionId))
            )
              throw back('unavailable');
            await setSessionCookie(ctx, {
              session,
              user: user as Parameters<typeof setSessionCookie>[1]['user'],
            });
            released = true;
          } finally {
            if (!released)
              await ctx.context.internalAdapter.deleteSession(session.token);
          }
          // A challenged browser joins on its first authenticated request, after proof.
          if (challenge) throw ctx.redirect(challenge.toString());
          await ensureSiteMembership(user.id, target.id);
          throw back();
        }
      ),
    },
  } satisfies BetterAuthPlugin;
}
