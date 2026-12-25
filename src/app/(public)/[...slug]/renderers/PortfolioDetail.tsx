import { getCachedPortfolio } from '../data';
import { getPortfolioTranslationSiblings } from '../queries';
import Image from 'next/image';

import { CONTENT_TYPES } from '@/config/cms';
import { SHORTCODE_COMPONENTS } from '@/config/shortcodes';
import { ShortcodeRenderer } from '@/core/components/content/ShortcodeRenderer';
import { PageLanguages } from '@/core/components/i18n/PageLanguages';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';

interface Props {
  slug: string;
  preview?: string;
}

export async function PortfolioDetail({ slug, preview }: Props) {
  const locale = await getLocale();
  const __ = await getServerTranslations();
  const item = await getCachedPortfolio(slug, locale, preview);

  const prefix = CONTENT_TYPES.find((c) => c.id === 'portfolio')?.urlPrefix;
  const siblings =
    preview === undefined && item.translationGroup
      ? await getPortfolioTranslationSiblings(item.id)
      : [];
  return (
    <article className="mx-auto max-w-3xl px-4 py-12">
      {prefix && (
        <PageLanguages
          slug={slug}
          prefix={prefix}
          siblings={
            preview === undefined
              ? [{ lang: item.lang, slug }, ...siblings]
              : []
          }
        />
      )}
      {preview && (
        <div className="mb-6 rounded-md border border-yellow-200 bg-yellow-50 px-4 py-2 text-sm text-yellow-800 dark:border-yellow-500/30 dark:bg-yellow-500/15 dark:text-yellow-300">
          {__('Preview mode — this content is not yet published.')}
        </div>
      )}

      {item.featuredImage && (
        <div
          className="relative mb-8 w-full"
          style={{ maxHeight: '400px', height: '400px' }}
        >
          <Image
            src={item.featuredImage}
            alt={item.featuredImageAlt ?? item.title}
            fill
            className="rounded-lg object-cover"
          />
        </div>
      )}

      <h1 className="text-3xl font-bold text-(--text-primary) sm:text-4xl">
        {item.title}
      </h1>

      {/* Project metadata bar */}
      <div className="mt-4 flex flex-wrap items-center gap-4 text-sm text-(--text-muted)">
        {item.clientName && (
          <span>
            <span className="font-medium text-(--text-secondary)">
              {item.clientName}
            </span>
          </span>
        )}
        {item.completedAt && (
          <time>
            {new Date(item.completedAt).toLocaleDateString(locale, {
              year: 'numeric',
              month: 'long',
            })}
          </time>
        )}
        {item.projectUrl && (
          <a
            href={item.projectUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-brand-600 hover:text-brand-700 hover:underline"
          >
            Visit Project
          </a>
        )}
      </div>

      {/* Tech stack chips */}
      {item.techStack && item.techStack.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-1.5">
          {item.techStack.map((tech) => (
            <span key={tech} className="tag">
              {tech}
            </span>
          ))}
        </div>
      )}

      {item.content && (
        <div className="prose mt-8 max-w-none prose-gray dark:prose-invert">
          <ShortcodeRenderer
            content={item.content}
            components={SHORTCODE_COMPONENTS}
          />
        </div>
      )}
    </article>
  );
}
