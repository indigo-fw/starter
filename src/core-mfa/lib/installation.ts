import type { BetterAuthOptions } from 'better-auth';

// An installed module must protect the host's actual session endpoint. A
// schema and an erasure hook alone do not enable browser verification.
export function checkMfaHost(options: BetterAuthOptions, secret: string) {
  const security = options.plugins?.filter((p) => p.id === 'indigo-mfa') ?? [];
  const plugin = security[0];
  const competing = options.plugins?.some(
    (p) =>
      p !== plugin &&
      Object.entries(p.endpoints ?? {}).some(
        ([key, endpoint]) =>
          key === 'getSession' ||
          key === 'mfa' ||
          key === 'resetPassword' ||
          key === 'requestPasswordReset' ||
          endpoint.path === '/request-password-reset' ||
          endpoint.path === '/reset-password' ||
          endpoint.path === '/get-session' ||
          endpoint.path === '/mfa'
      )
  );
  if (
    security.length !== 1 ||
    plugin?.endpoints?.getSession?.path !== '/get-session' ||
    plugin.endpoints.mfa?.path !== '/mfa' ||
    plugin.endpoints.resetPassword?.path !== '/reset-password' ||
    plugin.endpoints.requestPasswordReset?.path !== '/request-password-reset' ||
    !plugin.hooks?.before?.length ||
    !plugin.hooks.after?.length ||
    competing
  )
    throw new Error(
      'core-mfa requires one mfaPlugin with exclusive session and factor endpoints'
    );
  if (
    options.emailAndPassword?.enabled &&
    (options.emailAndPassword.revokeSessionsOnPasswordReset !== true ||
      options.secondaryStorage ||
      (options.verification?.storeIdentifier &&
        options.verification.storeIdentifier !== 'plain'))
  )
    throw new Error(
      'core-mfa password recovery requires database verification and session revocation'
    );
  if (options.session?.cookieCache?.enabled !== false)
    throw new Error('core-mfa requires cookie session caching to be disabled');
  if (
    Buffer.byteLength(secret) < 32 ||
    secret === 'better-auth-secret-12345678901234567890'
  )
    throw new Error(
      'core-mfa requires a dedicated Better Auth secret of at least 32 bytes'
    );
}

export async function requireMfaInstallation() {
  const { auth } = await import('@/lib/auth');
  const context = await auth.$context;
  checkMfaHost(context.options, context.secret);
}
