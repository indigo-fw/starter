import { siteConfig } from '@/config/site';

// Presentation only. Never infer identity, permissions or delivery eligibility
// from a placeholder domain. Projects may reserve one for anonymous users.
export function displayEmail(
  user: { email?: string | null; isAnonymous?: boolean | null } | undefined
) {
  const address = user?.email?.trim();
  if (!address || user?.isAnonymous === true) return null;
  const domain =
    'guestEmailDomain' in siteConfig ? siteConfig.guestEmailDomain : undefined;
  if (
    typeof domain === 'string' &&
    domain &&
    address.toLowerCase().endsWith('@' + domain.toLowerCase())
  )
    return null;
  return address;
}
