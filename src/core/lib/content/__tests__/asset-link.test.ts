// @vitest-environment node
import { resolveAssetUris } from '../asset-link';
import { expect, it, vi } from 'vitest';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('@/server/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: lookup }) }) }),
  },
}));
vi.mock('@/core/storage', () => ({
  getStorage: () => ({ url: (key: string) => 'https://images.invalid/' + key }),
}));

it('resolves exact paths once and leaves unregistered names with shared prefixes untouched', async () => {
  const small = 'cms://asset/en/a.jpg';
  const large = small + '.webp';
  const missing = small + '.png';
  lookup
    .mockResolvedValueOnce([{ filepath: 'a.123.jpg' }])
    .mockResolvedValueOnce([{ filepath: 'b.345.webp' }])
    .mockResolvedValueOnce([]);
  const url = 'https://images.invalid/a.123.jpg';
  expect(
    await resolveAssetUris(
      [small, large, missing, small + '?v=3#intro'].join(' ')
    )
  ).toBe(
    [
      url,
      'https://images.invalid/b.345.webp',
      missing,
      url + '?v=3#intro',
    ].join(' ')
  );
  expect(lookup).toHaveBeenCalledTimes(3);
});

it('treats substitution tokens in the URL as literal text', async () => {
  lookup.mockResolvedValueOnce([{ filepath: 'example/$&.jpg' }]);
  expect(await resolveAssetUris('Photo cms://asset/en/image.jpg')).toBe(
    'Photo https://images.invalid/example/$&.jpg'
  );
});
