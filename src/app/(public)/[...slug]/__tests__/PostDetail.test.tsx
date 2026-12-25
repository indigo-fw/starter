import { PostDetail } from '../renderers/PostDetail';
import { renderToReadableStream } from 'react-dom/server.edge';
import { beforeEach, expect, it, vi } from 'vitest';

import {
  clearCanonicalConfigs,
  setCanonicalConfig,
} from '@/core/lib/seo/canonical';
import { PostType } from '@/core/types/cms';

const mock = vi.hoisted(() => ({
  byline: vi.fn(),
  readAccount: vi.fn(),
  related: [] as Array<{
    id: string;
    type: number;
    title: string;
    slug: string;
  }>,
  newest: [] as Array<{
    id: string;
    type: number;
    title: string;
    slug: string;
  }>,
}));
const markup = async (node: React.ReactNode) => {
  const stream = await renderToReadableStream(node);
  await stream.allReady;
  return new Response(stream).text();
};
vi.mock('../byline', () => ({ publishedByline: mock.byline }));
vi.mock('@/server/db', () => ({ db: { select: mock.readAccount } }));
vi.mock('@/components/Link', () => ({
  Link: ({
    children,
    href,
    rel,
  }: {
    children: React.ReactNode;
    href: string | { params: { slug: string } };
    rel?: string;
  }) => (
    <a
      href={typeof href === 'string' ? href : '/author/' + href.params.slug}
      rel={rel}
    >
      {children}
    </a>
  ),
}));
vi.mock('@/config/cms', () => ({
  CONTENT_TYPES: [
    { postType: 1, urlPrefix: '/' },
    { id: 'blog', postType: 2, urlPrefix: '/blog/', authorInJsonLd: true },
    { postType: 73, urlPrefix: '/stories/' },
  ],
}));
vi.mock('../data', () => ({
  getCachedPost: async () => ({
    id: 'synthetic-article',
    authorId: 'staff-only',
    title: 'Synthetic title',
    content: 'Synthetic prose',
    metaDescription: 'Synthetic description',
  }),
  getCachedTRPC: async () => ({
    tags: { getForObject: async () => [] },
    cms: {
      getRelatedPosts: async () => mock.related,
      listPublished: async () => ({ results: mock.newest }),
    },
  }),
}));
vi.mock('../queries', () => ({ getAncestors: async () => [] }));
vi.mock('@/core/lib/content/vars', () => ({
  resolveContentVars: (value: string) => value,
  resolveRecordVarsAsync: async (fields: object) => fields,
}));
vi.mock('@/core/components/content/ShortcodeRenderer', () => ({
  ShortcodeRenderer: ({ content }: { content: string }) => <p>{content}</p>,
}));
vi.mock('@/generated/content-slots', () => ({
  CONTENT_SLOTS: {},
  ContentSlot: () => null,
}));
vi.mock('@/lib/locale-server', () => ({ getLocale: async () => 'de' }));
vi.mock('@/lib/translations-server', () => ({
  getServerTranslations: async () => (value: string) => value,
}));

beforeEach(() => {
  mock.related = [];
  mock.newest = [];
  mock.byline.mockReset().mockResolvedValue([]);
  mock.readAccount.mockReset();
  clearCanonicalConfigs();
  setCanonicalConfig({
    siteUrl: 'https://synthetic.example',
    defaultLocale: 'en',
    localePath: (path, locale) =>
      locale === 'en' ? path : '/' + locale + path,
  });
});

for (const example of [
  { type: PostType.PAGE, prefix: '/', schema: 'Article' },
  { type: PostType.BLOG, prefix: '/blog/', schema: 'BlogPosting' },
  { type: 73, prefix: '/stories/', schema: 'Article' },
]) {
  it(
    'renders prose and matching structured-data URLs for post type ' +
      example.type,
    async () => {
      const html = await markup(
        await PostDetail({ slug: 'synthetic-story', postType: example.type })
      );
      const document = new DOMParser().parseFromString(html, 'text/html');
      expect(document.querySelector('h1')?.textContent).toBe('Synthetic title');
      expect(document.body.textContent).toContain('Synthetic prose');
      const raw = [
        ...document.querySelectorAll('script[type=\"application/ld+json\"]'),
      ].at(-1)?.textContent;
      if (!raw) throw new Error('Article structured data missing');
      expect(mock.readAccount).not.toHaveBeenCalled();
      expect(html).not.toContain('staff-only');
      const json: unknown = JSON.parse(raw);
      expect(json).not.toHaveProperty('author');
      const url =
        'https://synthetic.example/de' + example.prefix + 'synthetic-story';
      expect(json).toMatchObject({
        '@type': example.schema,
        url,
        mainEntityOfPage: { '@id': url },
      });
    }
  );
}

it('uses the declared custom content prefix in related-post links', async () => {
  mock.related = [
    {
      id: 'synthetic-related',
      type: 73,
      title: 'Synthetic related story',
      slug: 'related-story',
    },
  ];
  const html = await markup(
    await PostDetail({ slug: 'synthetic-blog', postType: PostType.BLOG })
  );
  const document = new DOMParser().parseFromString(html, 'text/html');
  expect(
    document.querySelector('li a[href="/de/stories/related-story"]')
  ).not.toBeNull();
});

it('offers the newest other posts when no post shares a tag', async () => {
  mock.newest = ['synthetic-article', 'newest'].map((id) => ({
    id,
    type: 2,
    title: id,
    slug: id,
  }));
  const html = await markup(
    await PostDetail({ slug: 'synthetic-blog', postType: PostType.BLOG })
  );
  expect(html).toContain('href="/de/blog/newest"');
  expect(html).not.toContain('href="/de/blog/synthetic-article"');
});

it('links the visible byline and article schema to the same canonical editorial profile', async () => {
  const url = 'https://synthetic.example/author/reviewer';
  mock.byline.mockResolvedValue([{ name: 'Reviewer', slug: 'reviewer', url }]);
  const html = await markup(
    await PostDetail({ slug: 'article', postType: PostType.BLOG })
  );
  const doc = new DOMParser().parseFromString(html, 'text/html');
  expect(doc.querySelector('a[rel="author"]')?.getAttribute('href')).toBe(
    '/author/reviewer'
  );
  expect(doc.querySelector('a[rel="author"]')?.textContent).toBe('Reviewer');
  const raw = [
    ...doc.querySelectorAll('script[type=\"application/ld+json\"]'),
  ].at(-1)?.textContent;
  if (!raw) throw Error('Missing structured data');
  expect(JSON.parse(raw)).toMatchObject({
    author: {
      '@type': 'Person',
      '@id': url + '#person',
      name: 'Reviewer',
      url,
    },
  });
  expect(mock.readAccount).not.toHaveBeenCalled();
});
