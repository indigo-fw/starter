import CatchAllPage, { generateMetadata } from '../page';
import type { Metadata } from 'next';
import { beforeEach, expect, it, vi } from 'vitest';

import { currentSite, setRegisteredSites } from '@/core/lib/site/registry';

const mock = vi.hoisted(() => ({
  headers: vi.fn(),
  compiled: vi.fn(),
  resolve: vi.fn(),
  renderer: vi.fn(),
  metadata: vi.fn(),
}));

vi.mock('next/headers', () => ({ headers: mock.headers }));
vi.mock('../register-renderers', () => ({}));
vi.mock('../renderer-registry', () => ({
  getContentRenderer: (...args: unknown[]) => mock.renderer(...args),
}));
vi.mock('../resolve', () => ({
  resolveSlug: (...args: unknown[]) => mock.resolve(...args),
}));
vi.mock('@/config/cms', () => ({ CONTENT_TYPES: [] }));
vi.mock('@/config/site', () => ({
  siteConfig: { name: 'Synthetic', url: 'https://synthetic.example' },
}));
vi.mock('@/core/components/content/MdxContentPage', () => ({
  MdxContentPage: () => null,
}));
vi.mock('@/core/components/content/MdxTabsHydrator', () => ({
  MdxTabsHydrator: () => null,
}));
vi.mock('@/core/crud/slug-redirects', () => ({
  resolveSlugRedirect: vi.fn(),
}));
vi.mock('@/core/lib/content/renderer', () => ({
  getCachedCompiledContent: (...args: unknown[]) => mock.compiled(...args),
}));
vi.mock('@/core/lib/content/vars', () => ({
  resolveContentVars: (value: string) => value,
}));
vi.mock('@/core/lib/content/title-template', () => ({
  buildPageTitle: vi.fn(),
}));
vi.mock('@/core/lib/i18n/locale-server', () => ({
  getForwardedSearch: vi.fn(),
}));
vi.mock('@/core/lib/seo/canonical', () => ({
  buildCanonicalUrl: (path: string) => 'https://synthetic.example' + path,
}));
vi.mock('@/i18n/navigation', () => ({ permanentRedirect: vi.fn() }));
vi.mock('@/lib/locale-server', () => ({ getLocale: async () => 'en' }));

const ordinary: Metadata = {
  title: 'Synthetic published title',
  robots: { index: true, follow: true },
  alternates: {
    canonical: 'https://synthetic.example/example',
    languages: {
      en: 'https://synthetic.example/example',
      de: 'https://synthetic.example/de/example',
    },
  },
};

beforeEach(() => {
  mock.compiled.mockReset().mockResolvedValue(null);
  mock.resolve.mockReset().mockReturnValue({
    slug: 'example',
    contentType: { id: 'page' },
  });
  mock.metadata.mockReset().mockResolvedValue(ordinary);
  mock.renderer
    .mockReset()
    .mockReturnValue({ generateMetadata: mock.metadata });
});

function metadata(preview?: string) {
  return generateMetadata({
    params: Promise.resolve({ slug: ['example'] }),
    searchParams: Promise.resolve(preview === undefined ? {} : { preview }),
  });
}

it('leaves ordinary public metadata and its language alternatives intact', async () => {
  expect(await metadata()).toBe(ordinary);
});

it.each(['synthetic-token', ''])(
  'protects a preview parameter (%j) without mutating public metadata',
  async (token) => {
    const result = await metadata(token);
    expect(result).toEqual({
      ...ordinary,
      robots: { index: false, follow: false },
      alternates: { ...ordinary.alternates, languages: {} },
    });
    expect(ordinary.robots).toEqual({ index: true, follow: true });
    expect(ordinary.alternates?.languages).toHaveProperty('de');
  }
);

it.each(['unresolved', 'unregistered', 'failed'])(
  'retains preview protection for a %s metadata result',
  async (failure) => {
    if (failure === 'unresolved') mock.resolve.mockReturnValue(null);
    if (failure === 'unregistered') mock.renderer.mockReturnValue(undefined);
    if (failure === 'failed')
      mock.metadata.mockRejectedValue(new Error('Synthetic read failure'));
    expect(await metadata('synthetic-token')).toEqual({
      robots: { index: false, follow: false },
      alternates: { languages: {} },
    });
  }
);

it('protects file-based previews and retains their clean public canonical', async () => {
  mock.compiled.mockResolvedValue({
    content: { frontmatter: { title: 'Synthetic file title' } },
    html: '<p>Synthetic prose</p>',
  });
  const result = await metadata('synthetic-token');
  expect(result.robots).toEqual({ index: false, follow: false });
  expect(result.alternates).toEqual({
    canonical: 'https://synthetic.example/example',
    languages: {},
  });
  expect(mock.renderer).not.toHaveBeenCalled();
});

it('preserves Next redirect control flow for preview metadata', async () => {
  const redirect = Object.assign(new Error('Synthetic redirect'), {
    digest: 'NEXT_REDIRECT;replace;/current;308;',
  });
  mock.metadata.mockRejectedValue(redirect);
  await expect(metadata('synthetic-token')).rejects.toBe(redirect);
});

it('keeps the existing ordinary-read failure fallback', async () => {
  mock.metadata.mockRejectedValue(new Error('Synthetic read failure'));
  expect(await metadata()).toEqual({});
});

it('renders file metadata and body in the same registered site even on a cold request', async () => {
  setRegisteredSites([
    { id: 'first', name: 'First', origins: ['https://first.test'] },
    { id: 'second', name: 'Second', origins: ['https://second.test'] },
  ]);
  try {
    for (const host of [
      'first.test',
      'second.test',
      'first.test',
      'second.test',
      'bad.test',
    ])
      mock.headers.mockResolvedValueOnce(new Headers({ host }));
    const scopes: string[] = [];
    mock.compiled.mockImplementation(async () => {
      await Promise.resolve();
      const name = currentSite()?.name ?? 'unscoped';
      scopes.push(name);
      return {
        content: { frontmatter: { title: name + ' intro' } },
        html: '<p>' + name + '</p>',
      };
    });
    const results = await Promise.all([metadata(), metadata()]);
    expect(results.map((m) => m.title)).toEqual([
      'First intro | First',
      'Second intro | Second',
    ]);
    scopes.length = 0;
    const page = () =>
      CatchAllPage({
        params: Promise.resolve({ slug: ['example'] }),
        searchParams: Promise.resolve({}),
      });
    await Promise.all([page(), page()]);
    expect(scopes.sort()).toEqual(['First', 'Second']);
    await expect(page()).rejects.toThrow('Unknown site');
    expect(scopes).toHaveLength(2);
  } finally {
    setRegisteredSites(null);
    mock.headers.mockReset();
  }
});
