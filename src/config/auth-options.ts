import { type ProjectAuth, memberSession } from '@/core/lib/auth/project-auth';

/**
 * Project parts of the sign-in setup: own plugins, password check, extra providers and session
 * options. See the type for what each one does. Keep `satisfies`, it carries the plugin types.
 */
export const projectAuth = {
  onAPIError: undefined,
  session: {},
  password: undefined,
  socialProviders: () => ({}),
  guardPlugins: () => [],
  plugins: () => [],
  sessionPlugins: () => [memberSession()],
} satisfies ProjectAuth;
