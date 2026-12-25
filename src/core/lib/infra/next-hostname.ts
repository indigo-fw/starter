import { isIP } from 'node:net';

// NextURL represents loopback addresses as localhost. A different internal
// base makes a locale rewrite look external and sends it through the proxy again.
// Only for next({ hostname }). Never use this for socket binding or site policy.
export function nextHostname(hostname: string): string {
  if (
    hostname === '::1' ||
    hostname === '[::1]' ||
    (hostname.startsWith('127.') && isIP(hostname) === 4)
  )
    return 'localhost';
  return hostname;
}
