import { accountRoutes } from '@/config/routes';

/** The page where staff protect their own sign-in. */
export const securityHref: string = accountRoutes.security;

/**
 * Numbers beside the menu, by the countKey of an entry in admin-nav.ts. A project returns the
 * result of its own query here. It is a hook and runs on every dashboard page.
 */
export function useNavCounts(
  _signedIn: boolean
): Record<string, number> | undefined {
  return undefined;
}
