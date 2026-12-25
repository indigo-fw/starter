import { SHORTCODE_COMPONENTS } from '@/config/shortcodes';
import { CmsContent } from '@/core/components';
import { getLocale } from '@/core/lib/i18n/locale-server';
import { getPageCmsOverride } from '@/core/lib/seo/cms-override';

/**
 * Server component — renders CMS content for a coded route page.
 *
 * Fetches the CMS page override by slug, renders markdown + shortcodes
 * if content exists, renders nothing otherwise. Drop at the bottom of
 * any coded route page to let the SEO team add managed content.
 *
 * @example
 * // At the bottom of src/app/(public)/portfolio/page.tsx:
 * <CmsSlotContent slug="portfolio" />
 *
 * // Homepage:
 * <CmsSlotContent slug="" />
 */
export async function CmsSlotContent({
  slug,
  className,
}: {
  slug: string;
  className?: string;
}) {
  const cms = await getPageCmsOverride(slug);
  if (!cms?.content) return null;
  const locale = await getLocale();
  return (
    <CmsContent
      resolved
      content={cms.content}
      components={SHORTCODE_COMPONENTS}
      className={className}
      locale={locale}
    />
  );
}
