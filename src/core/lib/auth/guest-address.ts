import { siteConfig } from '@/config/site';

/** Reserved domain of the placeholder address an anonymous account carries. */
export const GUEST_EMAIL_DOMAIN = 'anonymous.local';

/**
 * Whether an address is a placeholder of an anonymous account, so nobody can read mail there.
 * Safe for the browser and the proxy. A project may reserve one more domain with
 * `siteConfig.guestEmailDomain`.
 */
export function isGuestAddress(email: string | null | undefined): boolean {
  const address = email?.toLowerCase();
  if (!address) return false;
  if (address.endsWith('@' + GUEST_EMAIL_DOMAIN)) return true;
  const domain: unknown =
    'guestEmailDomain' in siteConfig ? siteConfig.guestEmailDomain : undefined;
  return (
    typeof domain === 'string' &&
    domain !== '' &&
    address.endsWith('@' + domain.toLowerCase())
  );
}
