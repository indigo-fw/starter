import { destination } from '@/core/lib/auth/login-destination';

export { destination };
export function securityPath(back: string) {
  return (
    '/user/security?returnTo=' +
    encodeURIComponent(destination(back)) +
    '&login=1'
  );
}
/** A browser redirect may request verification. It never replays a mutation. */
export function verificationRedirect(
  error: unknown,
  back: string,
  meta?: Readonly<Record<string, unknown>>
) {
  if (
    meta?.handlesAuthError === true ||
    !error ||
    typeof error !== 'object' ||
    !('data' in error)
  )
    return null;
  const data = error.data;
  if (
    !data ||
    typeof data !== 'object' ||
    !('code' in data) ||
    data.code !== 'FORBIDDEN' ||
    !('recentSessionRequired' in data) ||
    data.recentSessionRequired !== true
  )
    return null;
  return (
    '/user/security?verify=1&returnTo=' + encodeURIComponent(destination(back))
  );
}
export async function finishLogin(back: string) {
  try {
    const response = await fetch('/api/auth/get-session', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const current: unknown = response.ok ? await response.json() : null;
    if (
      current &&
      typeof current === 'object' &&
      'user' in current &&
      current.user
    )
      return true;
  } catch {
    // No authenticated UI until the server confirms the session.
  }
  window.location.assign(securityPath(back));
  return false;
}
