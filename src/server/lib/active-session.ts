import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';

/**
 * Better Auth session that also honours ban/erasure invalidation.
 *
 * The cookie cache keeps a voided session valid for up to five minutes, so
 * every entry point outside tRPC (WebSocket upgrade, upload and other route
 * handlers) must use this instead of calling `auth.api.getSession` directly.
 */
export async function getActiveSession(headers: Headers) {
  const { auth } = await import('@/lib/auth');
  const session = await auth.api.getSession({ headers });
  if (!session?.user?.id) return session;
  const createdAt = (
    session.session as { createdAt?: Date | string } | undefined
  )?.createdAt;
  return isSessionInvalidated(session.user.id, createdAt) ? null : session;
}
