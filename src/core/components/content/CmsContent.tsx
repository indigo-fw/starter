import {
  type ShortcodeComponentMap,
  ShortcodeRenderer,
} from './ShortcodeRenderer';

import { resolveContentVars } from '@/core/lib/content/vars';

interface CmsContentProps {
  /** Resolved page overrides already include their site and locale substitutions. */
  resolved?: boolean;
  content: string;
  /** Shortcode component registry — pass from your project's config. */
  components: ShortcodeComponentMap;
  /** Optional className override for the outer section. */
  className?: string;
  /** Page locale for locale-dependent content variables (%CURRENT_DATE%). */
  locale?: string;
}

/**
 * Renders CMS markdown body content on coded route pages.
 *
 * Intended for SEO copy that the SEO team manages via CMS page overrides.
 * Uses ShortcodeRenderer for markdown + shortcode support.
 *
 * Usage in a coded route page:
 * ```tsx
 * const cms = await getCmsOverride(db, 'homepage', locale);
 * {cms?.content && <CmsContent content={cms.content} components={SHORTCODE_COMPONENTS} />}
 * ```
 */
export function CmsContent({
  content,
  components,
  className,
  locale,
  resolved = false,
}: CmsContentProps) {
  if (!content) return null;

  return (
    <section
      className={
        className ??
        'mx-auto max-w-4xl px-4 py-8 text-sm text-(--text-tertiary)'
      }
    >
      <div className="prose max-w-none prose-gray dark:prose-invert">
        <ShortcodeRenderer
          content={resolved ? content : resolveContentVars(content, locale)}
          components={components}
        />
      </div>
    </section>
  );
}
