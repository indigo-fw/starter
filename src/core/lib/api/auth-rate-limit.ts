import { edgeRateLimit } from './edge-rate-limit';

// Every password attempt spends the ordinary auth allowance first. The narrower
// rules mirror Better Auth's per-process limits even behind a load balancer.
const credentials = new Map([
  ['/api/auth/sign-in/email', 5],
  ['/api/auth/request-password-reset', 3],
  ['/api/auth/reset-password', 5],
]);
export async function allowAuthRequest(
  ip: string,
  pathname: string,
  method: string
) {
  const windowMs = 60_000;
  if (method === 'GET' && pathname === '/api/auth/get-session')
    // Pages read the session all the time and mobile networks share addresses. This is no
    // credential check, so it only stops floods. Keep it equal to the rule in src/lib/auth.ts.
    return edgeRateLimit('session-read:' + ip, windowMs, 3000);
  if (method === 'POST' && pathname === '/api/auth/mfa')
    return edgeRateLimit('mfa:' + ip, windowMs, 10);
  if (!(await edgeRateLimit(ip, windowMs, 10))) return false;
  if (method !== 'POST') return true;
  const path = pathname.replace(/\/$/, '');
  const cap = credentials.get(path);
  return (
    cap === undefined ||
    edgeRateLimit('credential:' + path + ':' + ip, windowMs, cap)
  );
}
