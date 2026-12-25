import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import { LanguageSuggestionBanner } from '@/core/components/i18n/LanguageSuggestionBanner';
import { LanguageSwitcher } from '@/core/components/i18n/LanguageSwitcher';
import {
  PageLanguages,
  languageDestination,
  usePageLanguages,
} from '@/core/components/i18n/PageLanguages';
import {
  getLanguageSuggestion,
  preferredLanguage,
} from '@/core/lib/i18n/language-suggestion';

const mocks = vi.hoisted(() => ({
  path: '/de/blog/bericht',
  accept: 'de-DE,de;q=0.9,en;q=0.8',
}));
vi.mock('next/navigation', () => ({ usePathname: () => mocks.path }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'accept-language': mocks.accept }),
}));
vi.mock('@/lib/auth-client', () => ({ useSession: () => ({ data: null }) }));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    auth: { setPreferredLocale: { useMutation: () => ({ mutate: vi.fn() }) } },
  },
}));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  mocks.path = '/de/blog/bericht';
});
const siblings = [
  { lang: 'de', slug: 'bericht' },
  { lang: 'en', slug: 'report' },
  { lang: 'fr', slug: 'résumé' },
];
const page = { path: '/de/blog/bericht', prefix: '/blog/', siblings };
const here = {
  pathname: page.path,
  search: '?ref=test&ref=two',
  hash: '#examples',
};
it('prefers the highest supported nonzero quality and respects tied order', async () => {
  const locales = ['en', 'de', 'fr'];
  expect(preferredLanguage('en;q=0.1,DE-at;q=0.9,fr;q=0.9', locales)).toBe(
    'de'
  );
  expect(preferredLanguage('xx, fr;q=0, *', locales)).toBeUndefined();
  expect(preferredLanguage('en;q=1.5,fr;q=invalid,de;q=0.02', locales)).toBe(
    'de'
  );
  expect(await getLanguageSuggestion('de', locales, {})).toBeNull();
});
it('keeps queries and fragments while replacing localized slugs, even for explicit default URLs', () => {
  expect(languageDestination(here, 'en', page)).toBe(
    '/en/blog/report?ref=test&ref=two#examples'
  );
  expect(languageDestination(here, 'fr', page)).toBe(
    '/fr/blog/r%C3%A9sum%C3%A9?ref=test&ref=two#examples'
  );
  expect(languageDestination(here, 'es', page)).toBe(
    '/es/blog/report?ref=test&ref=two#examples'
  );
  expect(
    languageDestination({ ...here, pathname: '/en/blog/report' }, 'de', null)
  ).toBe('/de/blog/report?ref=test&ref=two#examples');
  expect(languageDestination({ ...here, pathname: '/en' }, 'de', null)).toBe(
    '/de/?ref=test&ref=two#examples'
  );
  expect(
    languageDestination(here, 'fr', {
      ...page,
      siblings: [{ lang: 'de', slug: 'bericht' }],
    })
  ).toBe('/fr');
  expect(
    languageDestination(here, 'fr', {
      ...page,
      siblings: [{ lang: 'fr', slug: '../api' }],
    })
  ).toBe('/fr/blog/bericht?ref=test&ref=two#examples');
});
function Current() {
  const active = usePageLanguages();
  return <output>{active?.path ?? 'absent'}</output>;
}
it('drops navigation hints on route change, unmount and slug mismatch', () => {
  const renderPage = (slug: string) => (
    <>
      <Current />
      <PageLanguages slug={slug} prefix={page.prefix} siblings={siblings} />
    </>
  );
  const view = render(renderPage('bericht'));
  expect(screen.getByText(page.path)).toBeTruthy();
  mocks.path = '/de/blog/other';
  view.rerender(renderPage('bericht'));
  expect(screen.getByText('absent')).toBeTruthy();
  view.rerender(renderPage('other'));
  expect(screen.getByText(mocks.path)).toBeTruthy();
  view.rerender(<Current />);
  expect(screen.getByText('absent')).toBeTruthy();
});
it('shows only offered translations after the delay and remembers dismissal', () => {
  vi.useFakeTimers();
  const banner = (target: string) => (
    <>
      <LanguageSuggestionBanner
        suggestedLocale={target}
        defaultLocale="en"
        messageInCurrentLang="current"
        messageInSuggestedLang="switch"
      />
      <PageLanguages slug="bericht" prefix={page.prefix} siblings={siblings} />
    </>
  );
  const view = render(banner('fr'));
  expect(screen.queryByText('switch')).toBeNull();
  act(() => vi.advanceTimersByTime(3000));
  expect(screen.getByText('switch').getAttribute('lang')).toBe('fr');
  view.rerender(banner('es'));
  expect(screen.queryByText('switch')).toBeNull();
  view.rerender(banner('fr'));
  fireEvent.click(screen.getByLabelText('Dismiss'));
  view.unmount();
  render(banner('fr'));
  act(() => vi.advanceTimersByTime(3000));
  expect(screen.queryByText('switch')).toBeNull();
});
it('enables the menu only once the trigger can handle input', () => {
  const shell = document.createElement('div');
  shell.innerHTML = renderToStaticMarkup(<LanguageSwitcher />);
  expect(shell.querySelector('button')?.disabled).toBe(true);
  render(<LanguageSwitcher />);
  expect(screen.getByRole('button').hasAttribute('disabled')).toBe(false);
});
it('returns keyboard focus to the language menu trigger', () => {
  render(<LanguageSwitcher />);
  const button = screen.getByRole('button');
  fireEvent.click(button);
  expect(screen.getByText('Deutsch').getAttribute('aria-current')).toBe('true');
  fireEvent.keyDown(screen.getByText('English'), { key: 'Escape' });
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute('aria-expanded')).toBe('false');
});
