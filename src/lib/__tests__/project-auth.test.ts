// @vitest-environment node
import { type BetterAuthPlugin, betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { expect, it, vi } from 'vitest';

import { memberSession } from '@/core/lib/auth/project-auth';
import { Role } from '@/core/policy';

const password = vi.hoisted(() => ({
  hash: async () => 'project',
  verify: async () => false,
}));
vi.mock('@/config/auth-options', () => {
  const plugin = (id: string) => ({ id }) satisfies BetterAuthPlugin;
  return {
    projectAuth: {
      onAPIError: { errorURL: '/own-login' },
      session: { cookieCache: { enabled: false } },
      password,
      // A provider of the framework may not be replaced from here.
      socialProviders: () => ({
        twitter: { clientId: 'project', clientSecret: 'project' },
        google: { clientId: 'project', clientSecret: 'project' },
      }),
      guardPlugins: () => [plugin('guard')],
      plugins: () => [plugin('own')],
      sessionPlugins: () => [plugin('session')],
    },
  };
});

it('adds the project parts in a fixed order and keeps the safeguards of the framework', async () => {
  const { auth } = await import('@/lib/auth');
  const options = auth.options;
  expect(options.plugins.map((plugin) => plugin.id)).toEqual([
    'guard',
    'site-handoff',
    'own',
    'admin',
    'organization',
    'mcp-oauth-guard',
    'mcp',
    'session',
  ]);
  expect(options.onAPIError).toEqual({ errorURL: '/own-login' });
  expect(options.session).toMatchObject({
    expiresIn: 60 * 60 * 24 * 365,
    updateAge: 60 * 60 * 24 * 30,
    cookieCache: { enabled: false },
  });
  expect(options.emailAndPassword).toMatchObject({
    password,
    enabled: true,
    minPasswordLength: 6,
    revokeSessionsOnPasswordReset: true,
  });
  expect(options.socialProviders).toMatchObject({
    twitter: { clientId: 'project' },
    google: { clientId: process.env.GOOGLE_CLIENT_ID ?? '' },
  });
  expect(options.hooks.before).toBeTypeOf('function');
  expect(options.rateLimit.enabled).toBe(true);
}, 60_000);

it('gives callers a complete session without a role, a ban or an organization', async () => {
  const auth = betterAuth({
    baseURL: 'http://localhost',
    secret: 'synthetic-secret-for-the-session-shape-test',
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
    }),
    emailAndPassword: { enabled: true },
    plugins: [memberSession()],
  });
  const { headers } = await auth.api.signUpEmail({
    body: {
      email: 'member@example.test',
      name: 'Member',
      password: 'synthetic-password',
    },
    returnHeaders: true,
  });
  const cookie = headers.getSetCookie().map((value) => value.split(';')[0]);
  const session = await auth.api.getSession({
    headers: new Headers({ cookie: cookie.join('; ') }),
  });
  // Read by name: the exact fields must stay in the type that the callers see.
  expect(session?.user.role).toBe(Role.USER);
  expect(session?.user.banned).toBe(false);
  expect(session?.user.emailVerified).toBe(false);
  expect(session?.user.lang).toBeNull();
  expect(session?.session.activeOrganizationId).toBeNull();
  expect(await auth.api.getSession({ headers: new Headers() })).toBeNull();
});
