import type { BetterAuthOptions, BetterAuthPlugin } from 'better-auth';
import { customSession } from 'better-auth/plugins';

import { Role } from '@/core/policy';

/**
 * What a project may add to the Better Auth setup in `src/lib/auth.ts`. The project fills this in
 * `src/config/auth-options.ts` with `satisfies ProjectAuth`, never with a type annotation: the
 * exact plugin types must reach the `auth` object, or its callers lose the project endpoints.
 *
 * Plugins and providers are functions, so nothing is registered before `auth` is created.
 * A plugin order is a security decision: hooks run and endpoints win in the order of the list.
 */
export interface ProjectAuth {
  /** Where a failed provider sign-in ends. Undefined keeps the page of Better Auth. */
  onAPIError: BetterAuthOptions['onAPIError'];
  /** Session options laid over the defaults of the framework. */
  session: Pick<
    NonNullable<BetterAuthOptions['session']>,
    'expiresIn' | 'updateAge' | 'cookieCache'
  >;
  /** Own hashing and verification of passwords. Undefined keeps the one of Better Auth. */
  password: NonNullable<BetterAuthOptions['emailAndPassword']>['password'];
  /** Providers beside Google and Discord. Those two keep the setup of the framework. */
  socialProviders: () => NonNullable<BetterAuthOptions['socialProviders']>;
  /** Plugins that run before every plugin of the framework, such as a second factor. */
  guardPlugins: () => BetterAuthPlugin[];
  /** Plugins that run after the site handoff and before roles and organizations. */
  plugins: () => BetterAuthPlugin[];
  /**
   * The plugin that shapes `/get-session`: `memberSession()`. Empty only when a guard plugin
   * answers that endpoint itself, as core-mfa does. Two of them would replace each other.
   */
  sessionPlugins: () => BetterAuthPlugin[];
}

/** The session every caller of the framework expects: role, ban, language and organization. */
export function memberSession() {
  return customSession(async ({ user, session }) => {
    const u = user as Record<string, unknown>;
    return {
      user: {
        ...user,
        role: (u.role as string) ?? Role.USER,
        banned: (u.banned as boolean) ?? false,
        emailVerified: (u.emailVerified as boolean) ?? false,
        createdAt: (u.createdAt as string) ?? new Date().toISOString(),
        lang: (u.lang as string | null | undefined) ?? null,
      },
      session: {
        ...session,
        activeOrganizationId:
          ((session as Record<string, unknown>).activeOrganizationId as
            string | null) ?? null,
      },
    };
  });
}
