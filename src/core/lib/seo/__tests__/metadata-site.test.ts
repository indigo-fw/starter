// @vitest-environment node
import {
  buildAlternates,
  buildCanonicalUrl,
  clearCanonicalConfigs,
  setCanonicalConfig,
} from '../canonical';
import { requestBrand, scopedBrand, withMetadataSite } from '../metadata-site';
import { afterEach, expect, it, vi } from 'vitest';

import { currentSite, setRegisteredSites } from '@/core/lib/site/registry';

const read = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({ headers: read }));
afterEach(() => {
  setRegisteredSites(null);
  clearCanonicalConfigs();
  read.mockReset();
});
it('keeps canonical, social and language URLs on the registered primary origin across concurrent renders', async () => {
  setCanonicalConfig({
    siteUrl: 'https://default.test',
    defaultLocale: 'en',
    localePath: (p, l) => (l === 'en' ? p : '/' + l + p),
  });
  setRegisteredSites([
    {
      id: 'first',
      name: 'First',
      origins: ['https://first.test', 'https://alias.test'],
    },
    { id: 'second', name: 'Second', origins: ['https://second.test'] },
  ]);
  for (const host of ['alias.test', 'second.test', 'unknown.test'])
    read.mockResolvedValueOnce(
      new Headers({
        host,
        'x-forwarded-host': 'forged.test',
        'x-indigo-site': 'other',
      })
    );
  const render = () =>
    withMetadataSite(async (origin) => {
      await Promise.resolve();
      return {
        origin,
        canonical: buildCanonicalUrl('/blog', 'de'),
        alternates: buildAlternates('/blog', ['de', 'en']),
        scope: currentSite()?.id,
      };
    });
  const rows = await Promise.all([render(), render()]);
  for (const [i, id] of ['first', 'second'].entries()) {
    const origin = 'https://' + id + '.test';
    expect(rows[i]).toEqual({
      origin,
      canonical: origin + '/de/blog',
      scope: id,
      alternates: {
        de: origin + '/de/blog',
        en: origin + '/blog',
        'x-default': origin + '/blog',
      },
    });
  }
  await expect(render()).rejects.toThrow('Unknown site');
  expect(buildCanonicalUrl('/blog')).toBe('https://default.test/blog');
  expect(currentSite()).toBeUndefined();
});
it('avoids reading request headers on a static deployment', async () => {
  setRegisteredSites([]);
  expect(await withMetadataSite(async (origin) => origin ?? 'single')).toBe(
    'single'
  );
  expect(read).not.toHaveBeenCalled();
});

it('limits default assets and contacts to the configured site even for a shared name', async () => {
  const config = { name: 'Same', url: 'https://first.test' };
  setRegisteredSites([
    { id: 'first', name: 'Same', origins: [config.url, 'https://alias.test'] },
    { id: 'second', name: 'Same', origins: ['https://second.test'] },
  ]);
  expect(() => scopedBrand(config)).toThrow('Missing request site');
  for (const host of ['alias.test', 'second.test', 'unknown.test'])
    read.mockResolvedValueOnce(
      new Headers({ host, 'x-forwarded-host': 'first.test' })
    );
  expect(
    await Promise.all([requestBrand(config), requestBrand(config)])
  ).toEqual([
    { name: 'Same', primary: true },
    { name: 'Same', primary: false },
  ]);
  await expect(requestBrand(config)).rejects.toThrow('Unknown site');
});
it('keeps the default brand without headers in single-site mode', async () => {
  setRegisteredSites([]);
  expect(
    await requestBrand({ name: 'Default', url: 'https://only.test' })
  ).toEqual({ name: 'Default', primary: true });
  expect(read).not.toHaveBeenCalled();
});
