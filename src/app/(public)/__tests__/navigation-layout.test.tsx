import type { ReactNode } from 'react';

import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

import type { PublicShell } from '@/components/public/public-shell';
import type { PublicNavigationConfig } from '@/core/lib/navigation';

const mock = vi.hoisted(() => ({
  navigation: {} as PublicNavigationConfig,
  modules: [] as string[],
  shell: {} as PublicShell,
  request: vi.fn(),
  select: vi.fn(),
  mobile: vi.fn(),
  globalUi: vi.fn(),
}));
vi.mock('@/config/public-shell', () => ({
  publicShell: async (request: unknown) => {
    mock.request(request);
    return mock.shell;
  },
}));
vi.mock('@/config/public-navigation', () => ({
  get publicNavigation() {
    return mock.navigation;
  },
}));
vi.mock('@/generated/module-nav', () => ({
  get INSTALLED_MODULE_IDS() {
    return mock.modules;
  },
}));
vi.mock('@/generated/module-widgets', () => ({
  HEADER_WIDGETS: [
    { Component: () => <i data-cart="" />, module: 'core-store' },
    { Component: () => <i data-other-widget="" />, module: 'core-chat' },
  ],
  PUBLIC_LAYOUT_WIDGETS: [],
}));
vi.mock('@/components/Link', () => ({
  Link: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
  }) => (
    <a
      href={typeof href === 'string' ? href : '/synthetic-category'}
      {...props}
    >
      {children}
    </a>
  ),
}));
vi.mock('@/components/public/UserMenu', () => ({ UserMenu: () => null }));
vi.mock('@/components/public/DeferredGlobalUI', () => ({
  DeferredGlobalUI: (props: unknown) => {
    mock.globalUi(props);
    return null;
  },
}));
vi.mock('@/core/components/DynamicNav', () => ({
  DynamicNav: ({
    fallback,
    menuSlug,
  }: {
    fallback: ReactNode;
    menuSlug: string;
  }) => <div data-menu={menuSlug}>{fallback}</div>,
}));
vi.mock('@/core/components/MobileMenu', () => ({
  MobileMenu: (props: unknown) => {
    mock.mobile(props);
    return null;
  },
}));
vi.mock('@/core/components/InAppBrowserBanner', () => ({
  InAppBrowserBanner: () => null,
}));
vi.mock('@/core/components/ThemeToggle', () => ({ ThemeToggle: () => null }));
vi.mock('@/core/components/consent/ConsentGate', () => ({
  ConsentGate: () => null,
}));
vi.mock('@/core/components/consent/CookieSettingsButton', () => ({
  CookieSettingsButton: () => <button>Cookie settings</button>,
}));
vi.mock('@/core/components/i18n/LanguageSuggestionBanner', () => ({
  LanguageSuggestionBanner: () => null,
}));
vi.mock('@/core/components/i18n/LanguageSwitcher', () => ({
  LanguageSwitcher: () => null,
}));
vi.mock('@/core/lib/consent/context', () => ({
  ConsentProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/core/lib/consent/server', () => ({
  getServerConsent: async () => null,
}));
vi.mock('@/core/lib/i18n/language-suggestion', () => ({
  getLanguageSuggestion: async () => null,
}));
vi.mock('@/lib/locale-server', () => ({ getLocale: async () => 'de' }));
vi.mock('@/lib/translations', () => ({
  dataTranslations: () => (value: string) => value,
}));
vi.mock('@/lib/translations-server', () => ({
  getServerTranslations: async () => (value: string) => 'T:' + value,
}));
vi.mock('@/server/db', () => ({
  db: { select: (...args: unknown[]) => mock.select(...args) },
}));

beforeEach(() => {
  vi.resetModules();
  mock.navigation = {};
  mock.modules = [];
  mock.shell = {};
  mock.request.mockReset();
  mock.globalUi.mockReset();
  mock.mobile.mockReset();
  mock.select.mockReset().mockImplementation(() => ({
    from: () => ({
      where: () => ({
        orderBy: () => ({ limit: async () => [] }),
        limit: async () => [],
      }),
    }),
  }));
});

async function layout() {
  const { default: PublicLayout } = await import('../layout');
  const html = renderToStaticMarkup(
    await PublicLayout({ children: <p>Synthetic body</p> })
  );
  const document = new DOMParser().parseFromString(html, 'text/html');
  return document;
}

it('retains template navigation, credit and cookie control when no override is supplied', async () => {
  const document = await layout();
  expect(document.querySelector('header nav')?.textContent).toContain('T:Blog');
  expect(document.querySelector('header nav')?.textContent).toContain(
    'T:Showcase'
  );
  expect(document.querySelector('[data-menu]')?.getAttribute('data-menu')).toBe(
    'main'
  );
  expect(document.body.textContent).toContain('T:Powered by Indigo');
  expect(document.body.textContent).toContain('Cookie settings');
  expect(document.querySelector('a[href="/dashboard"]')).not.toBeNull();
  expect(document.querySelector('a[href="/store"]')).toBeNull();
});

it('retains default store links only when the optional module is built', async () => {
  mock.modules = ['core-store'];
  const document = await layout();
  expect(document.querySelector('header a[href="/store"]')).not.toBeNull();
  expect(mock.mobile).toHaveBeenCalledWith(
    expect.objectContaining({
      items: expect.arrayContaining([{ label: 'T:Store', url: '/de/store' }]),
    })
  );
});

it('uses one filtered config for desktop and localized mobile links without CMS reads', async () => {
  mock.navigation = {
    primary: [
      { label: 'Public', url: '/public' },
      { label: 'Chat', url: '/characters', requires: ['core-chat'] },
      { label: 'External', url: 'https://synthetic.example' },
    ],
    cmsMenuSlug: null,
    showCategoryLinks: false,
    showAdminLink: false,
    showRss: false,
    showFrameworkCredit: false,
    footerGroups: [
      { label: 'Help', items: [{ label: 'Contact', url: '/contact' }] },
    ],
  };
  const document = await layout();
  expect(mock.select).not.toHaveBeenCalled();
  expect(
    Array.from(document.querySelectorAll('header nav a'), (link) =>
      link.getAttribute('href')
    )
  ).toEqual(['/public', 'https://synthetic.example']);
  expect(mock.mobile).toHaveBeenCalledWith({
    items: [
      { label: 'T:Public', url: '/de/public' },
      { label: 'T:External', url: 'https://synthetic.example' },
    ],
    triggerClassName: 'lg:hidden',
  });
  expect(document.querySelector('a[href="/contact"]')).not.toBeNull();
  expect(document.querySelector('a[href="/dashboard"]')).toBeNull();
  expect(document.body.textContent).not.toContain('Powered by Indigo');
  expect(document.body.textContent).toContain('Cookie settings');
});

it('keeps an explicit empty navigation empty and omits empty optional footer groups', async () => {
  mock.navigation = {
    primary: [],
    footerGroups: [
      {
        label: 'Unavailable',
        items: [{ label: 'Chat', url: '/characters', requires: ['core-chat'] }],
      },
    ],
    showCategoryLinks: false,
  };
  const document = await layout();
  expect(document.querySelectorAll('header nav a')).toHaveLength(0);
  expect(document.body.textContent).not.toContain('Unavailable');
  expect(document.querySelector('[data-menu]')).toBeNull();
  expect(mock.mobile).toHaveBeenCalledWith({
    items: [],
    triggerClassName: 'lg:hidden',
  });
});

it('puts the parts of a project frame in place of its own, in the order of the page', async () => {
  mock.shell = {
    ConsentProvider: ({ children }) => <div data-consent="">{children}</div>,
    className: 'project-shell',
    header: <header>Project header</header>,
    afterHeader: <p>After header</p>,
    footer: <footer>Project footer</footer>,
    afterFooter: <p>After footer</p>,
    globalUi: { socialProviders: [], cookieConsent: {} },
  };
  const document = await layout();
  expect(mock.request).toHaveBeenCalledExactlyOnceWith({
    brand: expect.objectContaining({ primary: true }),
    locale: 'de',
  });
  const wrapper = document.querySelector('[data-consent] > .app-wrapper');
  expect(wrapper?.className).toBe('app-wrapper project-shell');
  expect(
    [...(wrapper?.children ?? [])]
      .filter((part) => part.tagName !== 'LINK')
      .map((part) => part.textContent)
  ).toEqual([
    'Project header',
    'After header',
    'Synthetic body',
    'Project footer',
    'After footer',
  ]);
  expect(mock.mobile).not.toHaveBeenCalled();
  // The privacy links of the framework cannot get lost.
  expect(mock.globalUi).toHaveBeenCalledWith(
    expect.objectContaining({
      cookieConsent: expect.objectContaining({
        privacyPolicyUrl: '/privacy-policy',
      }),
    })
  );
});

it('opens the menu of a project on every screen and hides only a cart without a store', async () => {
  mock.modules = ['core-store', 'core-chat'];
  const widgets = async () => {
    const page = await layout();
    return ['[data-cart]', '[data-other-widget]'].map(
      (part) => page.querySelectorAll(part).length
    );
  };
  expect(await widgets()).toEqual([1, 1]);
  mock.shell = { menu: [{ label: 'Chat', url: '/characters' }] };
  expect(await widgets()).toEqual([0, 1]);
  expect(mock.mobile).toHaveBeenLastCalledWith({
    items: [{ label: 'T:Chat', url: '/de/characters' }],
    triggerClassName: '',
  });
  mock.shell = { menu: [{ label: 'Store', url: '/store' }] };
  expect(await widgets()).toEqual([1, 1]);
});
