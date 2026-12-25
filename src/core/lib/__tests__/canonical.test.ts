import { withScope } from '../infra/scope';
import {
  buildAlternates,
  buildCanonicalUrl,
  setCanonicalConfig,
} from '../seo/canonical';
import { beforeEach, describe, expect, it } from 'vitest';

describe('buildCanonicalUrl', () => {
  beforeEach(() => {
    setCanonicalConfig({
      siteUrl: 'https://example.com',
      defaultLocale: 'en',
      localePath: (path, locale) =>
        locale === 'en' ? path : `/${locale}${path}`,
    });
  });

  it('builds absolute URL for default locale', () => {
    expect(buildCanonicalUrl('/blog/post')).toBe(
      'https://example.com/blog/post'
    );
  });

  it('builds locale-prefixed URL for non-default locale', () => {
    expect(buildCanonicalUrl('/blog/post', 'de')).toBe(
      'https://example.com/de/blog/post'
    );
  });

  it('uses default locale when none specified', () => {
    expect(buildCanonicalUrl('/about')).toBe('https://example.com/about');
  });

  it('handles root path', () => {
    expect(buildCanonicalUrl('/')).toBe('https://example.com/');
    expect(buildCanonicalUrl('/', 'fr')).toBe('https://example.com/fr/');
  });
});

describe('buildAlternates', () => {
  beforeEach(() => {
    setCanonicalConfig({
      siteUrl: 'https://example.com',
      defaultLocale: 'en',
      localePath: (path, locale) =>
        locale === 'en' ? path : `/${locale}${path}`,
    });
  });

  it('returns alternates map for multiple locales', () => {
    const result = buildAlternates('/blog', ['en', 'de', 'fr']);

    expect(result).toEqual({
      en: 'https://example.com/blog',
      de: 'https://example.com/de/blog',
      fr: 'https://example.com/fr/blog',
      'x-default': 'https://example.com/blog',
    });
  });

  it('returns undefined for single locale', () => {
    expect(buildAlternates('/blog', ['en'])).toBeUndefined();
  });

  it('does not invent a default-language URL when it is not available', () => {
    expect(buildAlternates('/video-generator', ['de', 'fr'])).toEqual({
      de: 'https://example.com/de/video-generator',
      fr: 'https://example.com/fr/video-generator',
    });
  });

  it('does not treat duplicate locale records as multiple translations', () => {
    expect(buildAlternates('/video-generator', ['de', 'de'])).toBeUndefined();
  });

  it('uses the current canonical scope and its own available default locale', () => {
    const scoped = withScope('synthetic-canonical-alternates', () => {
      setCanonicalConfig({
        siteUrl: 'https://partner.example',
        defaultLocale: 'de',
        localePath: (path, locale) =>
          locale === 'de' ? path : `/${locale}${path}`,
      });
      return buildAlternates('/video-generator', ['en', 'de']);
    });
    expect(scoped).toEqual({
      en: 'https://partner.example/en/video-generator',
      de: 'https://partner.example/video-generator',
      'x-default': 'https://partner.example/video-generator',
    });
    expect(
      buildAlternates('/video-generator', ['en', 'de'])?.['x-default']
    ).toBe('https://example.com/video-generator');
  });
});
