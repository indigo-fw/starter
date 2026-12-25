import { GUEST_EMAIL_DOMAIN, isGuestAddress } from './guest-address';
import type { GuestHistoryPolicy } from './guest-history';
import {
  type GuestResume,
  openGuestReturn,
  sealGuestReturn,
} from './guest-return';
import {
  type GuestBrowser,
  browserIdentity,
  guestDenied,
} from './guest-session';
import {
  type GuestProvider,
  beginGuestSocial,
  claimGuestSocial,
  guestProvider,
  guestStateSeconds,
} from './guest-social';
import {
  exchangeGuestCode,
  guestAuthorizationURL,
  guestClient,
} from './guest-social-client';
import { invalidateUserSessions } from './session-invalidation';
import { assertEmailAllowed } from './signup-guard';
import { nativeUserLifecycleFields, registerGuestUser } from './user-lifecycle';
import type { GenericEndpointContext } from '@better-auth/core';
import { runWithAdapter } from '@better-auth/core/context';
import { TRPCError } from '@trpc/server';
import type { BetterAuthPlugin } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  sendVerificationEmailFn,
} from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { parseUserOutput } from 'better-auth/db';
import { and, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { registrationLanguage } from '@/core/lib/email/account-locale';
import { runGuard } from '@/core/lib/module/module-hooks';
import { safeReturnPath, siteForHost } from '@/core/lib/site/registry';
import { Role } from '@/core/policy';
import { type DrizzleDBOrTx, db } from '@/server/db';
import * as schema from '@/server/db/schema';

/** What the project decides about its guests. Everything else is the same everywhere. */
export interface GuestAccountOptions<Resume extends GuestResume> {
  /**
   * Names the registration header (`x-<prefix>-registration`) and the signature of the return.
   * The register form sends the shown guest's ID in that header, or `new` for nobody.
   */
  prefix: string;
  /** The exact origin when guests may start and register on this host, else null. */
  origin: (host: string | null) => string | null;
  /** The workspace of a guest session. Start from `guestSessionOwner`. Null refuses. */
  organization: GuestHistoryPolicy;
  /** Providers a guest may register with on this host. */
  providers: (host: string | null) => GuestProvider[];
  /** Where a provider registration continues. The browser proposes, the server checks twice. */
  resume: {
    schema: z.ZodType<Resume>;
    /** A path of this site, checked for the new member. It never grants access. */
    destination: (
      tx: DrizzleDBOrTx,
      member: { userId: string; organizationId: string; resume?: Resume }
    ) => Promise<string>;
  };
}
/** The parts that do not touch the place to continue. */
type Rules = Pick<
  GuestAccountOptions<GuestResume>,
  'prefix' | 'origin' | 'organization' | 'providers'
> & { resume: { schema: z.ZodType<GuestResume> } };

const startBody = <Resume extends GuestResume>(options: {
  resume: { schema: z.ZodType<Resume> };
}) =>
  z.strictObject({
    provider: guestProvider,
    resume: options.resume.schema.optional(),
  });

/** Host names the site. Behind a proxy the request URL holds an internal address. */
function browserOrigin(options: Rules, ctx: GenericEndpointContext) {
  const request = ctx.request;
  if (!request) guestDenied();
  const origin = options.origin(request.headers.get('host'));
  const site = request.headers.get('sec-fetch-site');
  if (
    !origin ||
    request.headers.get('origin') !== origin ||
    (site !== null && site !== 'same-origin')
  )
    guestDenied();
  return origin;
}

function sessionIn(
  tx: DrizzleDBOrTx,
  ctx: GenericEndpointContext,
  userId: string,
  organizationId: string,
  dontRemember = false,
  createdAt?: Date
) {
  const adapter = drizzleAdapter(tx, { provider: 'pg', schema })(
    ctx.context.options
  );
  return runWithAdapter(adapter, () =>
    ctx.context.internalAdapter.createSession(
      userId,
      dontRemember,
      {
        activeOrganizationId: organizationId,
        ...(createdAt ? { createdAt } : {}),
      },
      true
    )
  );
}
async function guestOrg(
  options: Rules,
  tx: DrizzleDBOrTx,
  ctx: GenericEndpointContext,
  browser: GuestBrowser
) {
  const host = ctx.request?.headers.get('host') ?? null;
  const org = await options.organization(tx, {
    userId: browser.userId,
    sessionId: browser.sessionId,
    activeOrganizationId: browser.activeOrganizationId,
    host,
    siteId: siteForHost(host)?.id ?? null,
  });
  if (!org) guestDenied();
  return org;
}
async function startGuest(options: Rules, ctx: GenericEndpointContext) {
  browserOrigin(options, ctx);
  const existing = await browserIdentity(ctx);
  if (existing) {
    if (!existing.anonymous) guestDenied();
    await db.transaction((tx) => guestOrg(options, tx, ctx, existing));
    return ctx.json({ success: true });
  }
  const owner = crypto.randomUUID(),
    org = crypto.randomUUID();
  const result = await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(schema.user)
      .values({
        id: owner,
        name: 'Guest',
        email: owner + '@' + GUEST_EMAIL_DOMAIN,
        role: Role.USER,
        emailVerified: false,
        ...nativeUserLifecycleFields(true),
      })
      .returning();
    if (!user) guestDenied();
    await tx
      .insert(schema.organization)
      .values({ id: org, name: 'Personal workspace', slug: 'guest-' + org });
    await tx.insert(schema.member).values({
      id: crypto.randomUUID(),
      organizationId: org,
      userId: owner,
      role: 'owner',
    });
    const session = await sessionIn(tx, ctx, owner, org);
    return { user, session };
  });
  await setSessionCookie(ctx, result);
  ctx.setHeader('Cache-Control', 'private, no-store');
  return ctx.json({ success: true });
}

const signupShape = z.object({
  name: z.string().trim().min(1).max(255),
  email: z
    .email()
    .max(254)
    .transform((v) => v.toLowerCase()),
  password: z.string().max(1024),
  callbackURL: z.string().max(512).optional(),
  rememberMe: z.boolean().optional(),
});
function unavailable(): never {
  throw new APIError('UNPROCESSABLE_ENTITY', {
    message:
      'Unable to register using these details. If you already have an account, sign in.',
  });
}
function isUniqueError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  return (
    ('code' in err && err.code === '23505') ||
    ('cause' in err && err.cause !== err && isUniqueError(err.cause))
  );
}
// Returning a bare Response from a Better Auth before hook makes better-call
// merge the incoming request headers into it, including Cookie and Content-Length.
// Use the middleware's explicit router response and only server-issued cookies.
function guestReply(
  ctx: GenericEndpointContext,
  body: Record<string, unknown>,
  cookies?: Headers
) {
  const headers = new Headers({ 'Cache-Control': 'private, no-store' });
  for (const value of cookies?.getSetCookie() ?? [])
    headers.append('set-cookie', value);
  return ctx.json(body, Response.json(body, { headers }));
}

async function register<Resume extends GuestResume>(
  options: GuestAccountOptions<Resume>,
  ctx: GenericEndpointContext,
  browser: GuestBrowser
) {
  const origin = browserOrigin(options, ctx);
  if (!('responseHeaders' in ctx) || !(ctx.responseHeaders instanceof Headers))
    guestDenied();
  const outgoing = ctx.responseHeaders;
  const settings = ctx.context.options.emailAndPassword;
  if (!settings?.enabled || settings.disableSignUp) guestDenied();
  const parsed = signupShape.safeParse(ctx.body);
  if (!parsed.success)
    throw new APIError('BAD_REQUEST', {
      message: 'Check your name, email and password.',
    });
  const data = parsed.data;
  if (data.callbackURL) {
    const path = data.callbackURL.startsWith(origin + '/')
      ? data.callbackURL.slice(origin.length)
      : data.callbackURL;
    if (!safeReturnPath(path)) guestDenied();
  }
  if (isGuestAddress(data.email)) unavailable();
  assertEmailAllowed('/sign-up/email', data);
  const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
  if (
    data.password.length < minPasswordLength ||
    data.password.length > maxPasswordLength
  )
    throw new APIError('BAD_REQUEST', {
      message: 'Password length is outside the permitted range.',
    });
  const password = await ctx.context.password.hash(data.password);
  const autoSignIn =
    settings.autoSignIn !== false && !settings.requireEmailVerification;
  const result = await completeGuestRegistration(
    options,
    ctx,
    browser,
    data,
    { provider: 'credential', password },
    autoSignIn
  );
  if (
    ctx.context.options.emailVerification?.sendOnSignUp ??
    settings.requireEmailVerification
  )
    await sendVerificationEmailFn(ctx, result.user);
  return guestReply(
    ctx,
    {
      user: parseUserOutput(ctx.context.options, result.user),
      token: result.session?.token ?? null,
    },
    outgoing
  );
}

async function completeGuestRegistration<Resume extends GuestResume>(
  options: GuestAccountOptions<Resume>,
  ctx: GenericEndpointContext,
  browser: GuestBrowser,
  data: { email: string; name: string; rememberMe?: boolean },
  credential:
    | { provider: 'credential'; password: string }
    | {
        provider: GuestProvider;
        subject: string;
        organizationId: string;
        resume?: Resume;
      },
  autoSignIn: boolean
) {
  const result = await db
    .transaction(async (tx) => {
      // The lifecycle helper owns the lock order: fence, owner, then exact browser and credentials.
      let organizationId: string | undefined;
      const conversion = await registerGuestUser(
        tx,
        { userId: browser.userId, registrationId: crypto.randomUUID() },
        async (t) => {
          organizationId = await guestOrg(options, t, ctx, browser);
          if (
            credential.provider !== 'credential' &&
            credential.organizationId !== organizationId
          )
            guestDenied();
          const [emailOwner] = await t
            .select({ id: schema.user.id })
            .from(schema.user)
            .where(sql`lower(${schema.user.email})=${data.email}`)
            .limit(1);
          const [existingCredential] = await t
            .select({ id: schema.account.id })
            .from(schema.account)
            .where(
              and(
                eq(schema.account.userId, browser.userId),
                ne(schema.account.providerId, 'anonymous')
              )
            )
            .limit(1);
          const [guest] = await t
            .select({
              verified: schema.user.emailVerified,
              lang: schema.user.lang,
            })
            .from(schema.user)
            .where(eq(schema.user.id, browser.userId))
            .limit(1);
          if (emailOwner || existingCredential || !guest || guest.verified)
            unavailable();
          await t
            .delete(schema.account)
            .where(
              and(
                eq(schema.account.userId, browser.userId),
                eq(schema.account.providerId, 'anonymous')
              )
            );
          await t.insert(schema.account).values({
            id: crypto.randomUUID(),
            accountId:
              credential.provider === 'credential'
                ? browser.userId
                : credential.subject,
            userId: browser.userId,
            providerId: credential.provider,
            password:
              credential.provider === 'credential' ? credential.password : null,
          });
          await t
            .update(schema.user)
            .set({
              email: data.email,
              name: data.name,
              emailVerified: credential.provider !== 'credential',
              ...registrationLanguage(
                guest.lang,
                credential.provider === 'credential'
                  ? ctx.getCookie('preferred_locale')
                  : (credential.resume?.locale ??
                      ctx.getCookie('preferred_locale'))
              ),
              updatedAt: new Date(),
            })
            .where(eq(schema.user.id, browser.userId));
        }
      );
      if (!organizationId || !conversion.registrationId) guestDenied();
      // This workspace already exists. Never repeat signup awards or seed an imported billing identity.
      if (conversion.origin === 'native')
        await runGuard('user.guestConverted', tx, {
          userId: browser.userId,
          organizationId,
          registrationId: conversion.registrationId,
        });
      const [user] = await tx
        .select()
        .from(schema.user)
        .where(
          and(
            eq(schema.user.id, browser.userId),
            userWritableCondition(browser.userId)
          )
        )
        .limit(1);
      if (!user) guestDenied();
      const [previous] = await tx.execute<{ newest: number }>(
        sql`SELECT floor(extract(epoch FROM max(created_at AT TIME ZONE 'UTC'))*1000)::double precision AS newest FROM session WHERE user_id=${browser.userId}`
      );
      const cutoff = Math.max(Date.now(), previous?.newest ?? 0);
      await tx
        .delete(schema.session)
        .where(eq(schema.session.userId, browser.userId));
      const session = autoSignIn
        ? await sessionIn(
            tx,
            ctx,
            browser.userId,
            organizationId,
            data.rememberMe === false,
            new Date(cutoff + 1)
          )
        : null;
      const destination =
        session && credential.provider !== 'credential'
          ? await options.resume.destination(tx, {
              userId: user.id,
              organizationId,
              resume: credential.resume,
            })
          : '/';
      return { user, session, cutoff, destination };
    })
    .catch((err: unknown) => {
      if (
        isUniqueError(err) ||
        (err instanceof TRPCError && err.code === 'CONFLICT')
      )
        unavailable();
      if (
        err instanceof TRPCError &&
        ['FORBIDDEN', 'PRECONDITION_FAILED'].includes(err.code)
      )
        guestDenied();
      throw err;
    });
  await invalidateUserSessions(browser.userId, result.cutoff);
  if (result.session)
    await setSessionCookie(
      ctx,
      { user: result.user, session: result.session },
      data.rememberMe === false
    );
  return result;
}

function proofCookie(origin: string) {
  const secure = origin.startsWith('https:');
  return {
    name: (secure ? '__Host-' : '') + 'guest-conversion',
    options: {
      path: '/',
      httpOnly: true,
      secure,
      sameSite: 'lax' as const,
      maxAge: guestStateSeconds,
    },
  };
}

async function startGuestSocial(options: Rules, ctx: GenericEndpointContext) {
  const origin = browserOrigin(options, ctx);
  const { provider, resume } = startBody(options).parse(ctx.body);
  const browser = await browserIdentity(ctx);
  const client = guestClient(ctx, provider, origin, options.providers);
  if (
    !browser?.anonymous ||
    !client ||
    (resume && resume.owner !== browser.userId)
  )
    guestDenied();
  const proof = await db.transaction(async (tx) => {
    const organizationId = await guestOrg(options, tx, ctx, browser);
    return beginGuestSocial(tx, ctx.context.secret, {
      ...browser,
      organizationId,
      origin,
      provider,
      clientId: client.clientId,
    });
  });
  const cookie = proofCookie(origin);
  ctx.setCookie(
    cookie.name,
    await sealGuestReturn(options.prefix, ctx.context.secret, proof, resume),
    cookie.options
  );
  ctx.setHeader('Cache-Control', 'private, no-store');
  return ctx.json({ url: guestAuthorizationURL(client, proof) });
}

async function finishGuestSocial<Resume extends GuestResume>(
  options: GuestAccountOptions<Resume>,
  ctx: GenericEndpointContext,
  origin: string,
  provider: GuestProvider
) {
  const request = ctx.request;
  if (!request) guestDenied();
  const client = guestClient(ctx, provider, origin, options.providers);
  const browser = await browserIdentity(ctx);
  if (!client || !browser?.anonymous) guestDenied();
  const cookie = proofCookie(origin);
  const nonce = ctx.getCookie(cookie.name);
  const query = new URL(request.url).searchParams;
  const states = query.getAll('state');
  if (
    !nonce ||
    states.length !== 1 ||
    !states[0] ||
    (request.headers.get('cookie') ?? '')
      .split(';')
      .filter((v) => v.trimStart().startsWith(cookie.name + '=')).length !== 1
  )
    guestDenied();
  const state = states[0];
  const bound = await openGuestReturn(
    options.prefix,
    ctx.context.secret,
    { state, owner: browser.userId, cookie: nonce },
    options.resume.schema
  );
  const { proof, organizationId } = await db.transaction(async (tx) => {
    const organizationId = await guestOrg(options, tx, ctx, browser);
    const proof = await claimGuestSocial(
      tx,
      ctx.context.secret,
      {
        ...browser,
        organizationId,
        origin,
        provider,
        clientId: client.clientId,
      },
      state,
      bound.browser
    );
    return { proof, organizationId };
  });
  if (!proof) guestDenied();
  ctx.setCookie(cookie.name, '', { ...cookie.options, maxAge: 0 });
  const codes = query.getAll('code');
  if (
    query.has('error') ||
    codes.length !== 1 ||
    !codes[0] ||
    codes[0].length > 4096
  )
    guestDenied();
  const profile = await exchangeGuestCode(client, codes[0], proof);
  if (!profile || isGuestAddress(profile.email)) guestDenied();
  assertEmailAllowed('/sign-up/email', profile);
  if (
    !guestClient(ctx, provider, origin, options.providers) ||
    options.origin(request.headers.get('host')) !== origin
  )
    guestDenied();
  const result = await completeGuestRegistration(
    options,
    ctx,
    browser,
    profile,
    {
      provider,
      subject: profile.subject,
      organizationId,
      resume: bound.resume,
    },
    true
  );
  return result.destination;
}

async function guestSocialCallback<Resume extends GuestResume>(
  options: GuestAccountOptions<Resume>,
  ctx: GenericEndpointContext
) {
  ctx.setHeader('Cache-Control', 'private, no-store');
  ctx.setHeader('Referrer-Policy', 'no-referrer');
  const req = ctx.request;
  const origin = options.origin(req?.headers.get('host') ?? null);
  const provider = guestProvider.safeParse(ctx.params?.provider);
  if (!req || !origin || !provider.success) guestDenied();
  let destination: string;
  try {
    destination = await finishGuestSocial(options, ctx, origin, provider.data);
  } catch {
    // Do not leak credentials, provider errors or existing account details.
    throw ctx.redirect(origin + '/register?guestSocial=failed');
  }
  throw ctx.redirect(origin + destination);
}

const credentialActions = new Set([
  '/change-email',
  '/change-password',
  '/set-password',
  '/callback/:id',
  '/link-social',
  '/unlink-account',
  '/sign-in/social',
]);

/**
 * Accounts for visitors who did not register yet. A guest gets a real account with its own
 * workspace, keeps both when registering with an email or a provider, and never shares them
 * with an account that exists already.
 *
 * Install it in `plugins` of src/config/auth-options.ts, before the admin plugin. Read
 * USER_LIFECYCLE_NOTES.md first.
 */
export function guestAccounts<Resume extends GuestResume>(
  options: GuestAccountOptions<Resume>
) {
  const header = 'x-' + options.prefix + '-registration';
  return {
    id: 'guest-accounts',
    endpoints: {
      registerGuestSocial: createAuthEndpoint(
        '/guest-register/social',
        { method: 'POST', body: startBody(options) },
        (ctx) => startGuestSocial(options, ctx)
      ),
      completeGuestSocial: createAuthEndpoint(
        '/guest-register/callback/:provider',
        { method: 'GET' },
        (ctx) => guestSocialCallback(options, ctx)
      ),
      startGuest: createAuthEndpoint(
        '/sign-in/anonymous',
        { method: 'POST' },
        (ctx) => startGuest(options, ctx)
      ),
    },
    hooks: {
      before: [
        {
          matcher: (ctx) =>
            ctx.path === '/sign-up/email' ||
            ctx.path === '/change-email' ||
            ctx.path === '/request-password-reset' ||
            ctx.path === '/send-verification-email',
          handler: createAuthMiddleware(async (ctx) => {
            const address: unknown =
              ctx.path === '/change-email'
                ? ctx.body?.newEmail
                : ctx.body?.email;
            if (typeof address !== 'string' || !isGuestAddress(address.trim()))
              return;
            // Anonymous addresses are internal placeholders, never mailboxes or signup identities.
            if (ctx.path === '/request-password-reset')
              return guestReply(ctx, {
                status: true,
                message:
                  'If this email exists in our system, check your email for the reset link',
              });
            if (ctx.path === '/send-verification-email')
              return guestReply(ctx, { status: true });
            unavailable();
          }),
        },
        {
          matcher: (ctx) =>
            ctx.path === '/sign-up/email' ||
            credentialActions.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const current = await browserIdentity(ctx);
            if (ctx.path === '/sign-up/email') {
              // This is a precondition only. The signed cookie and locked owner remain authoritative.
              const expected = (ctx.request?.headers ?? ctx.headers)?.get(
                header
              );
              if (current?.anonymous && expected === current.userId) {
                return register(options, ctx, current);
              }
              if (
                current?.anonymous ||
                (expected != null && (expected !== 'new' || current))
              ) {
                throw new APIError('CONFLICT', {
                  code: 'REGISTRATION_SESSION_CHANGED',
                  message:
                    'Your session changed. Reload the page before registering.',
                });
              }
              return;
            }
            if (!current?.anonymous) return;
            throw new APIError('FORBIDDEN', {
              message:
                'Use guest registration to keep your chats. To use a different account, sign out first.',
            });
          }),
        },
      ],
    },
    rateLimit: [
      {
        pathMatcher: (path) =>
          path === '/sign-in/anonymous' ||
          path === '/sign-up/email' ||
          path === '/guest-register/social',
        window: 60,
        max: 5,
      },
    ],
  } satisfies BetterAuthPlugin;
}
