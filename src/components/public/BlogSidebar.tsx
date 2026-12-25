import { Link } from '@/components/Link';
import { getPathname } from '@/i18n/navigation';
import type { Locale } from '@/lib/constants';
import { getServerTranslations } from '@/lib/translations-server';
import { serverTRPC } from '@/lib/trpc/server';

/** Search and the common tags of the articles. The categories belong to characters, not to articles. */
export async function BlogSidebar({ lang: locale }: { lang: Locale }) {
  const __ = await getServerTranslations();
  const tags = await serverTRPC()
    .then((api) => api.tags.listPopular({ lang: locale, limit: 15 }))
    .catch(() => []);

  return (
    <aside className="mb-8 flex flex-wrap items-center justify-center gap-4">
      <form
        role="search"
        action={getPathname({ locale, href: '/search' })}
        method="GET"
        className="w-full max-w-md"
      >
        <input
          type="search"
          name="q"
          aria-label={__('Search')}
          placeholder={__('Search posts...')}
          className="input w-full"
        />
      </form>
      {tags.length > 0 && (
        <nav aria-label={__('Tags')} className="flex flex-wrap gap-1.5">
          {tags.map((tag) => (
            <Link
              key={tag.id}
              href={{ pathname: '/tag/[slug]', params: { slug: tag.slug } }}
              className="tag"
            >
              {tag.name}
            </Link>
          ))}
        </nav>
      )}
    </aside>
  );
}
