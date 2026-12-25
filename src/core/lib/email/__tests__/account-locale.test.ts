import { accountMailLocale, registrationLanguage } from '../account-locale';
import { renderTemplate } from '../template';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';

import { DEFAULT_LOCALE, LOCALES } from '@/lib/constants';

it('does not use unconfigured locale values as directory names', () => {
  for (const locale of [
    '../de',
    'sk/admin',
    'DE',
    'en_US',
    'constructor',
    { lang: 'sk' },
    undefined,
    null,
  ])
    expect(accountMailLocale(locale)).toBe(DEFAULT_LOCALE);
});

it.each(LOCALES)(
  'renders both account links in %s without losing query parameters or fallback branding',
  async (lang) => {
    expect(accountMailLocale(lang)).toBe(lang);
    const branding = {
      siteName: 'Example',
      siteUrl: 'https://example.invalid',
      contactEmail: 'contact@example.invalid',
      brandColor: '#220044',
      logoUrl: '',
    };
    const subjects = new Set<string>();
    for (const [template, key] of [
      ['password-reset', 'resetUrl'],
      ['verify-email', 'verifyUrl'],
    ] as const) {
      expect(existsSync('emails/' + lang + '/' + template + '.html')).toBe(
        true
      );
      const target =
        'https://example.invalid/' +
        template +
        '?token=synthetic&next=%2Fmember%3Fx%3D1';
      const { subject, html } = await renderTemplate(
        template,
        { name: '<test>', [key]: target },
        lang,
        branding
      );
      expect(subject).toContain(branding.siteName);
      expect(subject).not.toMatch(/[\r\n]|synthetic|\{\{/);
      subjects.add(subject);
      expect(html).not.toMatch(/<test>|\{\{|synthetic.*synthetic/);
      const destinations = Array.from(
        html.matchAll(/href="([^"]+)"/g),
        (match) => match[1]?.replaceAll('&amp;', '&')
      ).filter((url) => url !== branding.siteUrl);
      expect(destinations).toEqual([target]);
      expect(html).toContain('synthetic&amp;next=');
      const quoted = await renderTemplate(
        template,
        { name: 'Member', [key]: target + '"quoted' },
        lang,
        branding
      );
      expect(quoted.html).toContain('1&quot;quoted');
      expect(quoted.html).not.toContain('1"quoted');
      if (lang !== 'en') {
        expect(html).toContain('lang="' + lang + '"');
        expect(subject).not.toMatch(/Reset your|Verify your email/);
      }
    }
    expect(subjects.size).toBe(2);
  }
);

it('seeds only configured language preferences on unsaved accounts', () => {
  for (const locale of LOCALES) {
    expect(registrationLanguage(null, locale)).toEqual({ lang: locale });
    expect(registrationLanguage('fr', locale)).toEqual({});
  }
  for (const value of [undefined, 'DE', '../../sk', null, {}, ''])
    expect(registrationLanguage(undefined, value)).toEqual({});
});
