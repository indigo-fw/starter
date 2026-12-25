import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { admin, mcp, organization } from 'better-auth/plugins';
import { role } from 'better-auth/plugins/access';
import { eq } from 'drizzle-orm';

import { projectAuth } from '@/config/auth-options';
import {
  afterAuthCommit,
  authDatabaseWithEffects,
  readAuthCreationTimestamp,
} from '@/core/lib/auth/transaction-effects';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import {
  bindVerificationOwner,
  requireVerificationOwner,
} from '@/core/lib/auth/verification-owner';
import { enqueueTemplateEmail } from '@/core/lib/email';
import {
  accountMailLocale,
  registrationLanguage,
} from '@/core/lib/email/account-locale';
import { mcpOAuthGuard } from '@/core/lib/mcp/oauth-guard';
import { revokeAgentTokens } from '@/core/lib/mcp/oauth-tokens';
import { siteHandoff } from '@/core/lib/site/handoff-plugin';
import {
  siteForHost,
  siteHosts,
  sitesEnabled,
  trustedSiteOrigins,
} from '@/core/lib/site/registry';
import { Role } from '@/core/policy';
import { getServerAppUrl } from '@/lib/app-url-runtime';
import { handleUserCreated } from '@/lib/auth-hooks';
import { disposableEmailGuard } from '@/lib/auth-signup-guard';
import { db } from '@/server/db';
import { user as authUser } from '@/server/db/schema/auth';

// Kept apart, so a project may replace any of them in src/config/auth-options.ts.
const sessionDefaults = {
  expiresIn: 60 * 60 * 24 * 365, // 1 year
  updateAge: 60 * 60 * 24 * 30, // refresh monthly
  cookieCache: {
    enabled: true,
    maxAge: 5 * 60, // 5 min
  },
};

function createAuth() {
  return betterAuth({
    database: drizzleAdapter(authDatabaseWithEffects(db), {
      provider: 'pg',
      transaction: true,
    }),
    onAPIError: projectAuth.onAPIError,

    user: {
      modelName: 'user',
      fields: { name: 'name', emailVerified: 'emailVerified' },
      // Better Auth only returns columns it knows about, so `user.lang`
      // (written by auth.setPreferredLocale) must be declared to show up in
      // the session the proxy reads for locale fallback. `input: false` keeps
      // sign-up payloads from setting it.
      additionalFields: {
        lang: { type: 'string', required: false, input: false },
        identityOrigin: {
          type: 'string',
          required: false,
          input: false,
          returned: false,
        },
        isAnonymous: {
          type: 'boolean',
          required: false,
          input: false,
          returned: false,
        },
        registeredAt: {
          type: 'date',
          required: false,
          input: false,
          returned: false,
        },
        registrationId: {
          type: 'string',
          required: false,
          input: false,
          returned: false,
        },
      },
    },
    session: {
      modelName: 'session',
      ...sessionDefaults,
      ...projectAuth.session,
    },
    account: {
      modelName: 'account',
      accountLinking: {
        enabled: true,
        trustedProviders: ['google', 'discord'],
      },
    },

    emailAndPassword: {
      password: projectAuth.password,
      enabled: true,
      minPasswordLength: 6,
      requireEmailVerification: false, // We enforce grace period ourselves
      // One identity can hold sessions on several sites; a reset ends all of them.
      revokeSessionsOnPasswordReset: true,
      onPasswordReset: async ({ user }) => revokeAgentTokens(db, user.id),
      sendResetPassword: async ({ user, url }) => {
        await afterAuthCommit(() =>
          enqueueTemplateEmail(
            user.email,
            'password-reset',
            {
              name: user.name ?? 'there',
              resetUrl: url,
            },
            accountMailLocale('lang' in user ? user.lang : undefined),
            { accountId: user.id }
          )
        );
      },
    },

    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      beforeEmailVerification: requireVerificationOwner,
      sendVerificationEmail: async ({ user, url }) => {
        const verifyUrl = await bindVerificationOwner(user, url);
        await afterAuthCommit(() =>
          enqueueTemplateEmail(
            user.email,
            'verify-email',
            {
              name: user.name ?? 'there',
              verifyUrl,
            },
            accountMailLocale('lang' in user ? user.lang : undefined),
            { accountId: user.id }
          )
        );
      },
    },

    // Request-level guards run before the endpoint handler sees the body.
    // Disposable-address rejection on /sign-up/email and /change-email —
    // body in src/lib/auth-signup-guard.ts; off via AUTH_BLOCK_DISPOSABLE_EMAILS=false.
    hooks: {
      before: disposableEmailGuard,
    },

    databaseHooks: {
      user: {
        create: {
          // All current public creation endpoints register a member; guest provisioning is a separate trusted path.
          before: async (user, ctx) => ({
            data: {
              ...user,
              ...(ctx?.path === '/sign-up/email'
                ? registrationLanguage(
                    user.lang,
                    ctx.getCookie('preferred_locale')
                  )
                : {}),
              ...nativeUserLifecycleFields(
                false,
                await readAuthCreationTimestamp(db)
              ),
            },
          }),
          // Body extracted to `handleUserCreated` (top of file) for direct
          // unit-testability of the personal-org + hook-wiring path.
          after: async (user) => {
            // The installed Better Auth release also drains after-hooks after a rolled-back transaction.
            const [persisted] = await db
              .select({ id: authUser.id })
              .from(authUser)
              .where(eq(authUser.id, user.id))
              .limit(1);
            if (persisted) await handleUserCreated(user);
          },
        },
      },
    },

    socialProviders: {
      ...projectAuth.socialProviders(),
      google: {
        clientId: process.env.GOOGLE_CLIENT_ID ?? '',
        clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
        enabled: !!process.env.GOOGLE_CLIENT_ID,
      },
      discord: {
        clientId: process.env.DISCORD_CLIENT_ID ?? '',
        clientSecret: process.env.DISCORD_CLIENT_SECRET ?? '',
        enabled: !!process.env.DISCORD_CLIENT_ID,
      },
    },

    plugins: [
      ...projectAuth.guardPlugins(),
      siteHandoff(),
      ...projectAuth.plugins(),
      admin({
        defaultRole: Role.USER,
        adminRoles: [Role.ADMIN, Role.SUPERADMIN],
        roles: {
          [Role.USER]: role({}),
          [Role.EDITOR]: role({}),
          [Role.ADMIN]: role({}),
          [Role.SUPERADMIN]: role({}),
        },
      }),
      organization({
        allowUserToCreateOrganization: true,
        creatorRole: 'owner',
        membershipLimit: 100,
        sendInvitationEmail: async (
          { invitation, organization: org },
          request
        ) => {
          const { enqueueTemplateEmail } = await import('@/core/lib/email');
          // The brand the inviter used, else the deployment's own URL.
          const appUrl =
            siteForHost(request?.headers.get('host'))?.origin ??
            getServerAppUrl();
          await afterAuthCommit(() =>
            enqueueTemplateEmail(invitation.email, 'invitation', {
              organizationName: org.name,
              inviteUrl: `${appUrl}/dashboard/organizations?accept=${invitation.id}`,
              appUrl,
            })
          );
        },
      }),
      // OAuth 2.1 authorization server for MCP clients — lets agents log a
      // user in via browser popup (claude.ai custom connectors, Claude Code
      // OAuth flow) instead of manual API-key handoff. Dynamic client
      // registration is enabled so MCP clients can self-register. The guard
      // asks the user on the consent page; the plugin alone would not ask.
      mcpOAuthGuard({ loginPage: '/login', consentPage: '/oauth/consent' }),
      mcp({
        loginPage: '/login',
        oidcConfig: {
          loginPage: '/login',
          consentPage: '/oauth/consent',
          requirePKCE: true,
          allowPlainCodeChallengeMethod: false,
        },
      }),
      ...projectAuth.sessionPlugins(),
    ],

    // Defense-in-depth rate limiting at the Better Auth layer. The edge proxy
    // also throttles /api/auth/* (see src/proxy.ts), but that only runs on
    // hosted requests; this covers server-action / direct API-handler paths and
    // applies per-path caps regardless of the edge layer.
    //
    // Storage: default in-memory. This auth config has no secondaryStorage /
    // Redis handle wired in, so rate-limit counters are per-instance (not
    // shared across replicas). To make it multi-instance-safe, add
    // `secondaryStorage` (backed by getRequestRedis()) and switch this to
    // `storage: 'secondary-storage'`.
    rateLimit: {
      enabled: true,
      window: 60, // seconds
      max: 100, // default cap per window per IP
      customRules: {
        // Brute-force-sensitive endpoints get a much tighter window. Keys are
        // Better Auth's own endpoint paths (dist/api/routes/*.mjs) — a key
        // that matches no route is silently dead.
        '/sign-in/email': { window: 60, max: 5 },
        '/request-password-reset': { window: 60, max: 3 },
        '/reset-password': { window: 60, max: 5 },
        // Every page load reads the session, and many people share one mobile address.
        // The token is random and long, so guessing it is not a realistic attack.
        '/get-session': { window: 60, max: 3000 },
      },
      storage: 'memory',
    },

    advanced: {
      // Generate in the app: the existing text PKs have no database UUID default.
      database: { generateId: () => crypto.randomUUID() },
      useSecureCookies: process.env.NODE_ENV === 'production',
    },

    // BETTER_AUTH_URL is a plain (non-NEXT_PUBLIC) var — Next.js does NOT inline
    // it at build time, so it stays runtime-overridable on the VPS.
    // Falls back to NEXT_PUBLIC_APP_URL for local dev. With registered sites,
    // the base URL follows the request's brand (host and protocol pinned by
    // the proxy), so verification and reset links land on the brand that
    // sent them.
    baseURL: sitesEnabled()
      ? {
          allowedHosts: siteHosts(),
          fallback:
            process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL,
        }
      : (process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL),
    // Registered sites of this deployment may call the auth API from their own
    // origin; empty in single-site mode, where baseURL alone is trusted.
    trustedOrigins: () => trustedSiteOrigins(),
  });
}

const globalForAuth = globalThis as unknown as {
  betterAuth: ReturnType<typeof createAuth> | undefined;
};

export const auth = globalForAuth.betterAuth ?? createAuth();

if (process.env.NODE_ENV !== 'production') {
  globalForAuth.betterAuth = auth;
}

export type Auth = typeof auth;
