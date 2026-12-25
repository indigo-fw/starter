/**
 * Side-effect: configures the core canonical URL builder.
 * Import once in any server entry point that needs canonical URLs.
 */
import { siteConfig } from '@/config/site';
import { setCanonicalConfig } from '@/core/lib/seo/canonical';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { canonicalLocalePath } from '@/lib/locale';

setCanonicalConfig({
  siteUrl: siteConfig.url,
  defaultLocale: DEFAULT_LOCALE,
  localePath: canonicalLocalePath as (path: string, locale: string) => string,
});
