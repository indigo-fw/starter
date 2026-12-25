import { cache } from 'react';

import { TRPCError } from '@trpc/server';
import type { Metadata } from 'next';
import Image from 'next/image';
import { notFound } from 'next/navigation';

import '@/config/canonical-init';
import { CONTENT_TYPES } from '@/config/cms';
import { siteConfig } from '@/config/site';
import {
  isPublicAuthorSlug,
  publicAuthorAvatar,
  publicAuthorLinks,
  publicAuthorPath,
} from '@/core-authors/lib/public-author';
import { PostCard } from '@/core/components/PostCard';
import { StructuredData } from '@/core/components/seo/StructuredData';
import { buildCanonicalUrl } from '@/core/lib/seo/canonical';
import { scopedBrand, withMetadataSite } from '@/core/lib/seo/metadata-site';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { localePath } from '@/lib/locale';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';
import { serverTRPC } from '@/lib/trpc/server';

interface Props {
  params: Promise<{ slug: string }>;
}

const getAuthor = cache(async (slug: string) => {
  if (!isPublicAuthorSlug(slug)) notFound();
  const api = await serverTRPC();
  try {
    return await api.authors.getBySlug({ slug });
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'NOT_FOUND') notFound();
    throw error;
  }
});

export async function generateMetadata(props: Props): Promise<Metadata> {
  return withMetadataSite(() => authorMetadata(props));
}

async function authorMetadata({ params }: Props): Promise<Metadata> {
  const [{ slug }, locale, __] = await Promise.all([
    params,
    getLocale(),
    getServerTranslations(),
  ]);
  const author = await getAuthor(slug);
  const avatar = publicAuthorAvatar(author.avatar);
  const canonical = buildCanonicalUrl(publicAuthorPath(author.slug));
  const title = `${author.name} | ${scopedBrand(siteConfig).name}`;
  const description =
    author.bio?.slice(0, 160) || __('Posts by {name}', { name: author.name });
  return {
    title,
    description,
    alternates: { canonical },
    ...(locale !== DEFAULT_LOCALE && {
      robots: { index: false, follow: true },
    }),
    openGraph: {
      locale,
      title,
      description,
      url: canonical,
      ...(avatar && { images: [{ url: avatar, alt: author.name }] }),
    },
  };
}

export default async function AuthorPage(props: Props) {
  return withMetadataSite(() => renderAuthor(props));
}

async function renderAuthor({ params }: Props) {
  const [{ slug }, locale, __] = await Promise.all([
    params,
    getLocale(),
    getServerTranslations(),
  ]);
  const author = await getAuthor(slug);
  const api = await serverTRPC();
  const { results } = await api.authors.getPostsByAuthor({
    authorId: author.id,
    lang: locale,
    pageSize: 20,
  });
  const avatar = publicAuthorAvatar(author.avatar);
  const links = publicAuthorLinks(author.socialUrls);
  const profileUrl = buildCanonicalUrl(publicAuthorPath(author.slug));
  const posts = results.flatMap((post) => {
    const type = CONTENT_TYPES.find((value) => value.postType === post.type);
    return type
      ? [{ ...post, path: type.urlPrefix + encodeURIComponent(post.slug) }]
      : [];
  });
  const personId = profileUrl + '#person';

  return (
    <article className="app-container py-12">
      <header className="mx-auto mb-12 max-w-2xl text-center">
        {avatar && (
          <Image
            src={avatar}
            alt=""
            width={96}
            height={96}
            className="mx-auto mb-4 rounded-full object-cover"
          />
        )}
        <h1 className="text-3xl font-bold">{author.name}</h1>
        {author.bio && (
          <p className="mt-3 text-(--text-secondary)">{author.bio}</p>
        )}
        {links.length > 0 && (
          <ul className="mt-4 flex flex-wrap justify-center gap-3">
            {links.map(({ label, url }) => (
              <li key={label}>
                <a className="underline" href={url} rel="noopener noreferrer">
                  {label}
                </a>
              </li>
            ))}
          </ul>
        )}
      </header>
      <section className="mx-auto max-w-3xl space-y-4">
        <h2 className="text-xl font-semibold">
          {__('Posts by {name}', { name: author.name })}
        </h2>
        {posts.length === 0 && <p>{__('No articles yet.')}</p>}
        {posts.map((post) => (
          <PostCard
            key={post.id}
            title={post.title}
            href={localePath(post.path, locale)}
            metaDescription={post.metaDescription}
            publishedAt={post.publishedAt}
            locale={locale}
          />
        ))}
      </section>
      {locale === DEFAULT_LOCALE && (
        <StructuredData
          data={{
            '@context': 'https://schema.org',
            '@type': 'ProfilePage',
            '@id': profileUrl + '#profile',
            url: profileUrl,
            mainEntity: {
              '@type': 'Person',
              '@id': personId,
              name: author.name,
              url: profileUrl,
              ...(author.bio && { description: author.bio }),
              ...(avatar && { image: new URL(avatar, profileUrl).href }),
              ...(links.length > 0 && { sameAs: links.map(({ url }) => url) }),
            },
            hasPart: posts
              .filter((post) => !post.noindex)
              .map((post) => ({
                '@type': 'Article',
                headline: post.title,
                url: buildCanonicalUrl(post.path, locale),
                author: { '@id': personId },
              })),
          }}
        />
      )}
    </article>
  );
}
