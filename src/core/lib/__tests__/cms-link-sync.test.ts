import {
  broadcastCmsLinkInvalidation,
  cacheKey,
  getCached,
  initCmsLinkSync,
  linkCacheRevision,
  setCache,
} from '../content/cms-link-sync';
import { expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({
  publish: vi.fn().mockResolvedValue(1),
  subscribe: vi.fn().mockResolvedValue(undefined),
  on: vi.fn(),
}));
vi.mock('@/core/lib/infra/redis', () => ({
  getPublisher: () => redis,
  getSubscriber: () => redis,
}));

it('separates anchors, locale and explicit language', () => {
  const ref = { slug: 'prices', fragment: 'details' };
  const key = cacheKey(ref, 'de');
  expect(key).not.toBe(cacheKey({ ...ref, fragment: 'faq' }, 'de'));
  expect(key).not.toBe(cacheKey({ ...ref, lang: 'en' }, 'de'));
  expect(key).not.toBe(cacheKey(ref, 'en'));
});

it('can broadcast on a cold worker and discard local and remote stale reads', async () => {
  const before = linkCacheRevision();
  broadcastCmsLinkInvalidation();
  expect(linkCacheRevision()).not.toBe(before);
  await initCmsLinkSync();
  expect(redis.subscribe).toHaveBeenCalledTimes(1);
  expect(redis.publish).toHaveBeenCalledWith('cms-link:invalidate', '1');
  const after = linkCacheRevision();
  setCache('example', { href: '/test', title: 'Test', locale: 'en' });
  const listener = redis.on.mock.calls.find(
    ([event]) => event === 'message'
  )?.[1];
  expect(listener).toBeTypeOf('function');
  listener('other:channel');
  expect(getCached('example')?.href).toBe('/test');
  listener('cms-link:invalidate');
  expect(getCached('example')).toBeUndefined();
  expect(linkCacheRevision()).not.toBe(after);
});
