import { headers } from 'next/headers';

import {
  registeredSites,
  safeReturnPath,
  siteById,
} from '@/core/lib/site/registry';
import { SITE_HEADER } from '@/core/lib/site/request';
import { getServerTranslations } from '@/lib/translations-server';

/**
 * On a brand's login page, offers the customer's account on the other brands
 * of this deployment. Each link starts the one-use sign-in handoff; nothing is
 * shared between browsers or deployments. Renders nothing in single-site mode.
 */
export async function SiteHandoffLinks({
  callbackUrl,
}: {
  callbackUrl?: string | string[] | null;
}) {
  const current = siteById((await headers()).get(SITE_HEADER) ?? '');
  if (!current) return null;
  const others = registeredSites().filter((site) => site.id !== current.id);
  if (!others.length) return null;
  const __ = await getServerTranslations();
  const returnPath =
    safeReturnPath(typeof callbackUrl === 'string' ? callbackUrl : null) ?? '/';
  return (
    <section
      aria-label={__('Use your account from another site')}
      className="mt-8 space-y-2 text-center"
    >
      <p className="text-(--text-secondary)">
        {__('Already have an account on one of our other sites?')}
      </p>
      <ul className="space-y-2">
        {others.map((site) => {
          const href =
            '/api/auth/site-handoff/start?source=' +
            encodeURIComponent(site.id) +
            '&return=' +
            encodeURIComponent(returnPath);
          return (
            <li key={site.id}>
              <a className="btn w-full" href={href} rel="nofollow">
                {__('Continue with your {site} account', { site: site.name })}
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
