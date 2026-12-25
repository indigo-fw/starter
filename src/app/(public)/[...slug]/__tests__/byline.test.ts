import { publishedByline } from '../byline';
import { expect, it, vi } from 'vitest';

import { setCmsPostAuthors } from '@/core/lib/content/cms-post-authors';
import {
  clearCanonicalConfigs,
  setCanonicalConfig,
} from '@/core/lib/seo/canonical';
import { PostType } from '@/core/types/cms';

vi.mock('@/server/db', () => ({ db: {} }));
it('omits staff-only authors and exposes only the assigned public identity with the canonical URL', async () => {
  clearCanonicalConfigs();
  setCanonicalConfig({
    siteUrl: 'https://synthetic.example',
    defaultLocale: 'en',
    localePath: (path) => path,
  });
  const read = vi.fn();
  const publicByline = vi.fn().mockResolvedValue([
    {
      id: 'editorial-id',
      slug: 'équipe',
      name: 'Editorial team',
      userId: 'private',
      email: 'private@example.test',
    },
  ]);
  setCmsPostAuthors({ read, replace: vi.fn() });
  expect(await publishedByline('post', PostType.BLOG)).toEqual([]);
  setCmsPostAuthors({ read, replace: vi.fn(), publicByline });
  expect(await publishedByline('page', PostType.PAGE)).toEqual([]);
  expect(await publishedByline('unknown', 912)).toEqual([]);
  expect(await publishedByline('post', PostType.BLOG)).toEqual([
    {
      name: 'Editorial team',
      slug: 'équipe',
      url: 'https://synthetic.example/author/%C3%A9quipe',
    },
  ]);
  expect(publicByline).toHaveBeenCalledExactlyOnceWith({}, 'post', 'blog');
  expect(read).not.toHaveBeenCalled();
});
