import { canonicalLocalePath, localePath } from '../locale';
import { expect, it } from 'vitest';

it('uses the non-redirecting localized root while retaining the default root', () => {
  expect(canonicalLocalePath('/', 'en')).toBe('/');
  expect(canonicalLocalePath('/', 'de')).toBe('/de');
  expect(canonicalLocalePath('', 'fr')).toBe('/fr');
});
it('preserves non-root routes and the existing UI helper contract', () => {
  expect(canonicalLocalePath('/roleplay/story', 'de')).toBe(
    '/de/roleplay/story'
  );
  expect(canonicalLocalePath('video-generator', 'fr')).toBe(
    '/fr/video-generator'
  );
  expect(localePath('/', 'de')).toBe('/de/');
});
