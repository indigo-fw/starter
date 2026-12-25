import { registerMfa } from '../register';
import { type Notice, notifyAfterCommit } from './notices';
import { atomicPasswordReset, requestRecovery } from './password-reset';
import { type Browser, access, perform, request, signedIn } from './service';
import type { GenericEndpointContext } from '@better-auth/core';
import type { BetterAuthPlugin } from 'better-auth';
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSession,
  getSessionFromCtx,
} from 'better-auth/api';
import { z } from 'zod';

import { isImpersonation } from '@/core/lib/auth/guest-history';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import { Role } from '@/core/policy';
import type { DrizzleDB } from '@/server/db';

type Options = {
  db: DrizzleDB;
  site: (host: string | null) => { origin: string; issuer: string } | null;
  notify: Notice;
  resetPaths?: readonly string[];
};
type Login = {
  user: { id: string };
  session: { id: string; userId: string; createdAt: Date | string };
};
const name = () =>
  process.env.NODE_ENV === 'production' ? '__Host-indigo-mfa' : 'indigo-mfa';
export function remembered(headers: Headers | undefined) {
  const prefix = name() + '=';
  const matches = headers
    ?.get('cookie')
    ?.split(';')
    .map((s) => s.trim())
    .filter((v) => v.startsWith(prefix));
  return matches?.length === 1 ? matches[0].slice(prefix.length) : undefined;
}
function denied(): never {
  throw new APIError('FORBIDDEN', { message: 'Account verification required' });
}
function identity(
  ctx: GenericEndpointContext,
  s: Login,
  site: ReturnType<Options['site']>
): Browser {
  if (
    isImpersonation(s.session) ||
    s.session.userId !== s.user.id ||
    isSessionInvalidated(s.user.id, s.session.createdAt)
  )
    denied();
  return {
    userId: s.user.id,
    sessionId: s.session.id,
    key: ctx.context.secret,
    origin: site?.origin ?? '',
    issuer: site?.issuer ?? '',
    device: remembered(ctx.headers),
  };
}
function singleCookie(ctx: GenericEndpointContext) {
  const prefix = ctx.context.authCookies.sessionToken.name + '=';
  return (
    ctx.headers
      ?.get('cookie')
      ?.split(';')
      .filter((v) => v.trimStart().startsWith(prefix)).length === 1
  );
}
const publicPaths = new Set([
  '/get-session',
  '/mfa',
  '/sign-out',
  '/sign-in/email',
  '/sign-up/email',
  '/sign-in/social',
  '/callback/:id',
  '/verify-email',
  '/request-password-reset',
  '/reset-password',
  '/reset-password/:token',
  '/request-password-reset/:token',
  '/sign-in/anonymous',
  '/guest-register/social',
  '/guest-register/callback/:provider',
  '/site-handoff/start',
  '/site-handoff/callback',
  '/admin/stop-impersonating',
  '/mcp/get-session',
  '/mcp/register',
  '/mcp/token',
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource',
]);
const sensitive = new Set([
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/change-email',
  '/change-password',
  '/set-password',
  '/link-social',
  '/unlink-account',
  '/delete-user',
  '/delete-user/callback',
  '/get-access-token',
  '/refresh-token',
  '/mcp/authorize',
]);
const primaryPaths = new Set([
  '/sign-in/email',
  '/callback/:id',
  '/sign-up/email',
]);
const query = z
  .object({
    disableRefresh: z.boolean().optional(),
    disableCookieCache: z
      .boolean()
      .or(z.string().transform((value) => value === 'true'))
      .optional(),
  })
  .optional();

export function mfaPlugin({
  db,
  site,
  notify,
  resetPaths = ['/reset-password', '/dashboard/reset-password'],
}: Options) {
  const destinations = new Set(resetPaths);
  if (
    !destinations.size ||
    resetPaths.some(
      (path) => !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path)
    )
  )
    throw new Error('Invalid recovery form path');
  registerMfa(db);
  return {
    id: 'indigo-mfa',
    endpoints: {
      resetPassword: atomicPasswordReset,
      requestPasswordReset: requestRecovery,
      // Better Auth's customSession callback type requires a non-null record.
      // Returning null here also gives server callers a genuinely absent session.
      getSession: createAuthEndpoint(
        '/get-session',
        { method: 'GET', query, requireHeaders: true },
        async (ctx) => {
          if (!singleCookie(ctx)) return ctx.json(null);
          const result = await getSession()({
            ...ctx,
            query: { ...ctx.query, disableCookieCache: true },
            asResponse: false,
            returnHeaders: true,
            returnStatus: false,
          });
          const s = result.response;
          if (
            !s ||
            isSessionInvalidated(s.user.id, s.session.createdAt) ||
            isImpersonation(s.session)
          )
            return ctx.json(null);
          const active = await access(db, identity(ctx, s, null));
          if (!active) return ctx.json(null);
          if (
            !('responseHeaders' in ctx) ||
            !(ctx.responseHeaders instanceof Headers)
          )
            denied();
          for (const value of result.headers.getSetCookie())
            ctx.responseHeaders.append('set-cookie', value);
          const u = s.user as Record<string, unknown>;
          const session = s.session as Record<string, unknown>;
          if (
            (u.role ?? Role.USER) !== active.role ||
            s.user.email !== active.email
          )
            return ctx.json(null);
          return ctx.json({
            user: {
              ...s.user,
              role: active.role,
              banned: false,
              emailVerified: s.user.emailVerified,
              createdAt: new Date(s.user.createdAt).toISOString(),
              lang: typeof u.lang === 'string' ? u.lang : null,
            },
            session: {
              ...s.session,
              activeOrganizationId:
                typeof session.activeOrganizationId === 'string'
                  ? session.activeOrganizationId
                  : null,
            },
          });
        }
      ),
      mfa: createAuthEndpoint(
        '/mfa',
        { method: 'POST', body: request, requireHeaders: true },
        async (ctx) => {
          const req = ctx.request;
          // Host names the site. Behind a proxy the request URL holds an internal address.
          const current = site(req?.headers.get('host') ?? null);
          const fetchSite = req?.headers.get('sec-fetch-site');
          if (
            !current ||
            !req ||
            req.headers.get('origin') !== current.origin ||
            (fetchSite && fetchSite !== 'same-origin') ||
            !singleCookie(ctx) ||
            req.headers.get('content-type')?.split(';')[0].trim() !==
              'application/json'
          )
            denied();
          ctx.setHeader('Cache-Control', 'private, no-store');
          const s = await getSessionFromCtx(ctx, {
            disableCookieCache: true,
            disableRefresh: true,
          });
          if (!s)
            throw new APIError('UNAUTHORIZED', { message: 'Sign in again' });
          const c = identity(ctx, s, current);
          // Never forward database errors with query parameters to Better Auth logs.
          const result = await perform(db, c, ctx.body).catch(() => {
            throw new APIError('INTERNAL_SERVER_ERROR', {
              message: 'Verification unavailable',
            });
          });
          if (!result.ok) return ctx.json(result);
          const internal: typeof result & { device?: string; clear?: boolean } =
            result;
          const { device, clear, ...body } = internal;
          if (device || clear)
            ctx.setCookie(name(), device ?? '', {
              path: '/',
              httpOnly: true,
              sameSite: 'lax',
              secure: process.env.NODE_ENV === 'production',
              maxAge: device ? 2592000 : 0,
            });
          if (device) await notifyAfterCommit(notify, c.userId, 'remember');
          if (
            [
              'enroll',
              'recover',
              'rotate',
              'forget',
              'disable',
              'addKey',
              'removeKey',
            ].includes(ctx.body.action)
          )
            await notifyAfterCommit(notify, c.userId, ctx.body.action);
          return ctx.json(body);
        }
      ),
    },
    hooks: {
      before: [
        {
          matcher: (ctx) =>
            ctx.path === '/request-password-reset' ||
            ctx.path === '/reset-password/:token',
          handler: createAuthMiddleware(async (ctx) => {
            const callback =
              ctx.path === '/request-password-reset'
                ? ctx.body?.redirectTo
                : ctx.query?.callbackURL;
            if (
              callback === undefined &&
              ctx.path === '/request-password-reset'
            )
              return;
            // A trusted host may also serve redirects or analytics pages. Only
            // the exact recovery forms may receive this one-time credential.
            if (typeof callback !== 'string' || !destinations.has(callback))
              denied();
          }),
        },
        {
          matcher: (ctx) => !publicPaths.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.path === '/admin/impersonate-user') denied();
            const s = await getSessionFromCtx(ctx, {
              disableCookieCache: true,
              disableRefresh: true,
            });
            if (!s) {
              // An anonymous endpoint can proceed without a session cookie. A
              // failed lookup must not fall through to a second session reader.
              if (
                ctx.headers
                  ?.get('cookie')
                  ?.split(';')
                  .some((value) =>
                    value
                      .trimStart()
                      .startsWith(
                        ctx.context.authCookies.sessionToken.name + '='
                      )
                  )
              )
                denied();
              return;
            }
            if (
              !singleCookie(ctx) ||
              !(await access(
                db,
                identity(ctx, s, null),
                sensitive.has(ctx.path ?? '') || ctx.path?.startsWith('/admin/')
              ))
            )
              denied();
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => primaryPaths.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const s = ctx.context.newSession;
            if (s && !isImpersonation(s.session))
              await signedIn(db, identity(ctx, s, null));
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
