import type { MetadataRoute } from 'next';

import { DASHBOARD_PREFIX } from '@/config/routes';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import { moduleRouters } from '@/generated/module-routers';
import { getServerAppUrl } from '@/lib/app-url';
import { env } from '@/lib/env';

// Force runtime evaluation — robots policy and sitemap URLs depend on runtime env vars
// (INDIGO_ROBOTS_PROFILE, BETTER_AUTH_URL) that are not available at build time.
export const dynamic = 'force-dynamic';

/**
 * Dynamic robots.txt — branches by `INDIGO_ROBOTS_PROFILE`:
 *
 * - `production` (default) — surgical: hide dashboard + sensitive API endpoints.
 *     For an installed app on its own domain. Marketing + content fully indexable.
 * - `demo`                  — selective: index `/` and `/docs/`, hide every app
 *     surface (signup, login, dashboard, all `/api/`, preview tokens). For the
 *     public demo instance, where seeded content resets hourly and most app
 *     pages are noise to search engines.
 * - `preview`               — blanket Disallow: /. For staging / preview deploys.
 *
 * NEVER ship a static `public/robots.txt` — files in `public/` shadow routes
 * at the same URL, which would apply the static policy to every deploy of this
 * image regardless of profile.
 */
export default async function robots(): Promise<MetadataRoute.Robots> {
  const base = await withMetadataSite(
    async (origin) => origin ?? getServerAppUrl()
  );
  // /news-sitemap.xml is served by core-authors (Google News). Advertise it only
  // when that module is installed — otherwise crawlers hit a 404. Its `authors`
  // router is present in the generated map iff core-authors is installed.
  const sitemap = [`${base}/sitemap.xml`];
  if ('authors' in moduleRouters) sitemap.push(`${base}/news-sitemap.xml`);

  if (env.INDIGO_ROBOTS_PROFILE === 'preview') {
    return { rules: [{ userAgent: '*', disallow: '/' }], sitemap };
  }

  if (env.INDIGO_ROBOTS_PROFILE === 'demo') {
    return {
      rules: [
        {
          userAgent: '*',
          allow: ['/', '/docs/'],
          disallow: [
            `${DASHBOARD_PREFIX}/`,
            '/api/',
            '/signup',
            '/login',
            '/preview/',
            '/*?token=*',
            '/*?previewToken=*',
          ],
        },
      ],
      sitemap,
    };
  }

  // production
  return {
    rules: [
      {
        userAgent: '*',
        disallow: [`${DASHBOARD_PREFIX}/`, '/api/webhooks/', '/api/health'],
      },
    ],
    sitemap,
  };
}
