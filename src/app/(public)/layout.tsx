import { Suspense } from 'react';

import { and, asc, eq, isNull } from 'drizzle-orm';
import { Rss, Search } from 'lucide-react';

import { Link } from '@/components/Link';
import { AppFooter } from '@/components/public/AppFooter';
import { AppNav } from '@/components/public/AppNav';
import { DeferredGlobalUI } from '@/components/public/DeferredGlobalUI';
import { UserMenu } from '@/components/public/UserMenu';
import { publicNavigation } from '@/config/public-navigation';
import { publicShell } from '@/config/public-shell';
import { adminRoutes, apiRoutes, contentRoutes } from '@/config/routes';
import { siteConfig } from '@/config/site';
import { DynamicNav } from '@/core/components/DynamicNav';
import { InAppBrowserBanner } from '@/core/components/InAppBrowserBanner';
import { MobileMenu } from '@/core/components/MobileMenu';
import { ThemeToggle } from '@/core/components/ThemeToggle';
import { ConsentGate } from '@/core/components/consent/ConsentGate';
import { CookieSettingsButton } from '@/core/components/consent/CookieSettingsButton';
import { LanguageSuggestionBanner } from '@/core/components/i18n/LanguageSuggestionBanner';
import { LanguageSwitcher } from '@/core/components/i18n/LanguageSwitcher';
import { configuredSocialProviders } from '@/core/lib/auth/social-availability';
import { ConsentProvider } from '@/core/lib/consent/context';
import { getServerConsent } from '@/core/lib/consent/server';
import { publicationDue } from '@/core/lib/content/publication-time';
import { getLanguageSuggestion } from '@/core/lib/i18n/language-suggestion';
import {
  type PublicNavigationItem,
  availableNavigationItems,
} from '@/core/lib/navigation';
import { requestBrand } from '@/core/lib/seo/metadata-site';
import { ContentStatus } from '@/core/types/cms';
import { INSTALLED_MODULE_IDS } from '@/generated/module-nav';
import {
  HEADER_WIDGETS,
  PUBLIC_LAYOUT_WIDGETS,
} from '@/generated/module-widgets';
import {
  DEFAULT_LOCALE,
  LOCALES,
  LOCALE_LABELS,
  type Locale,
} from '@/lib/constants';
import { localePath } from '@/lib/locale';
import { getLocale } from '@/lib/locale-server';
import { dataTranslations } from '@/lib/translations';
import {
  type TranslationFn,
  getServerTranslations,
} from '@/lib/translations-server';
import { cn } from '@/lib/utils';
import { db } from '@/server/db';
import { cmsCategories, cmsMenuItems, cmsMenus } from '@/server/db/schema';

import '@/core/styles/frontend/index.css';
import '@/core/styles/tokens-public.css';

// Extraction marker — ensures the language suggestion key appears in public PO files
const storeInstalled = INSTALLED_MODULE_IDS.includes('core-store');
const primaryItems =
  publicNavigation.primary === undefined
    ? undefined
    : availableNavigationItems(publicNavigation.primary, INSTALLED_MODULE_IDS);
const footerGroups = publicNavigation.footerGroups
  ?.map((group) => ({
    ...group,
    items: availableNavigationItems(group.items, INSTALLED_MODULE_IDS),
  }))
  .filter((group) => group.items.length > 0);
const _d = dataTranslations('General');
_d('This page is available in {language}');

async function getPublishedCategories(locale: Locale) {
  try {
    return await db
      .select({ name: cmsCategories.name, slug: cmsCategories.slug })
      .from(cmsCategories)
      .where(
        and(
          eq(cmsCategories.status, ContentStatus.PUBLISHED),
          publicationDue(cmsCategories.publishedAt),
          eq(cmsCategories.lang, locale),
          isNull(cmsCategories.deletedAt)
        )
      )
      .orderBy(cmsCategories.order)
      .limit(8);
  } catch {
    return [];
  }
}

/** Build serialized nav items for mobile menu — tries DB menu first, falls back to categories */
async function getMobileNavItems(
  categories: { name: string; slug: string }[],
  locale: Locale,
  __: TranslationFn,
  items: readonly PublicNavigationItem[] | undefined
) {
  if (items !== undefined) {
    return items.map((item) => ({
      label: __(item.label),
      url:
        item.url.startsWith('/') && !item.url.startsWith('//')
          ? localePath(item.url, locale)
          : item.url,
    }));
  }
  try {
    const [menu] =
      publicNavigation.cmsMenuSlug === null
        ? []
        : await db
            .select()
            .from(cmsMenus)
            .where(eq(cmsMenus.slug, publicNavigation.cmsMenuSlug ?? 'main'))
            .limit(1);

    if (menu) {
      const items = await db
        .select({ label: cmsMenuItems.label, url: cmsMenuItems.url })
        .from(cmsMenuItems)
        .where(eq(cmsMenuItems.menuId, menu.id))
        .orderBy(asc(cmsMenuItems.order))
        .limit(20);

      if (items.length > 0) {
        return items.map((i) => ({
          label: i.label,
          url: localePath(i.url ?? '/', locale),
        }));
      }
    }
  } catch {
    // fall through
  }

  // Fallback: Blog + categories
  return [
    { label: __('Blog'), url: localePath(contentRoutes.blog, locale) },
    ...categories.map((c) => ({
      label: c.name,
      url: localePath(`/category/${c.slug}`, locale),
    })),
    {
      label: __('Portfolio'),
      url: localePath(contentRoutes.portfolio, locale),
    },
    { label: __('Showcase'), url: localePath(contentRoutes.showcase, locale) },
    ...(storeInstalled
      ? [{ label: __('Store'), url: localePath(contentRoutes.store, locale) }]
      : []),
    { label: __('Search'), url: localePath(contentRoutes.search, locale) },
  ];
}

export default async function PublicLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const brand = await requestBrand(siteConfig);
  const locale = await getLocale();
  const [__, categories, langSuggestion, initialConsent, shell] =
    await Promise.all([
      getServerTranslations(),
      publicNavigation.showCategoryLinks === false
        ? Promise.resolve([])
        : getPublishedCategories(locale),
      getLanguageSuggestion(locale, LOCALES, LOCALE_LABELS),
      getServerConsent(),
      publicShell({ brand, locale }),
    ]);
  const { menu } = shell;
  const mobileItems = shell.header
    ? []
    : await getMobileNavItems(categories, locale, __, menu ?? primaryItems);
  const PageConsentProvider = shell.ConsentProvider ?? ConsentProvider;
  const fallbackNav = (
    <>
      <Link href="/blog" className="app-nav-link">
        {__('Blog')}
      </Link>
      {categories.map((cat) => (
        <Link
          key={cat.slug}
          href={{ pathname: '/category/[slug]', params: { slug: cat.slug } }}
          className="app-nav-link"
        >
          {cat.name}
        </Link>
      ))}
      <Link href="/showcase" className="app-nav-link">
        {__('Showcase')}
      </Link>
      {storeInstalled && (
        <Link href="/store" className="app-nav-link">
          {__('Store')}
        </Link>
      )}
    </>
  );

  return (
    <PageConsentProvider initialConsent={initialConsent}>
      <div className={cn('app-wrapper', shell.className)} data-page="public">
        <Suspense fallback={null}>
          {PUBLIC_LAYOUT_WIDGETS.map((entry, i) => {
            const W = entry.Component;
            if (entry.consentCategory) {
              return (
                <ConsentGate key={i} category={entry.consentCategory}>
                  <W />
                </ConsentGate>
              );
            }
            return <W key={i} />;
          })}
        </Suspense>
        <link
          rel="alternate"
          type="application/rss+xml"
          title={`${brand.name} — ${__('Blog RSS')}`}
          href={`${apiRoutes.feedBlog}?lang=${locale}`}
        />

        {/* ═══ Header ═══ */}
        {shell.header ?? (
          <header className="app-header">
            <div className="app-toolbar app-container">
              <AppNav
                logo={
                  <Link href="/" className="app-logo">
                    {brand.name}
                  </Link>
                }
                nav={
                  <nav
                    className="app-nav hidden lg:flex"
                    aria-label={__('Main navigation')}
                  >
                    {primaryItems !== undefined ? (
                      primaryItems.map((item) => (
                        <Link
                          key={item.url}
                          href={item.url}
                          className="app-nav-link"
                        >
                          {__(item.label)}
                        </Link>
                      ))
                    ) : publicNavigation.cmsMenuSlug === null ? (
                      fallbackNav
                    ) : (
                      <DynamicNav
                        menuSlug={publicNavigation.cmsMenuSlug ?? 'main'}
                        fallback={fallbackNav}
                      />
                    )}
                  </nav>
                }
                actions={
                  <>
                    <Link
                      href="/search"
                      className="icon-btn"
                      title={__('Search')}
                    >
                      <Search className="h-4 w-4" />
                    </Link>
                    {/* Module-contributed header widgets (e.g. core-store's CartWidget),
                    declared via `layoutWidgets: [{ slot: 'header', … }]` in module
                    config, so removing a module never breaks this layout. */}
                    {HEADER_WIDGETS.map((entry, i) => {
                      const W = entry.Component;
                      // A menu without a shop has no cart either.
                      if (
                        entry.module === 'core-store' &&
                        menu &&
                        !menu.some((item) => item.url === '/store')
                      )
                        return null;
                      return <W key={i} />;
                    })}
                    <LanguageSwitcher />
                    <ThemeToggle />
                    <UserMenu />
                    <MobileMenu
                      items={mobileItems}
                      triggerClassName={menu ? '' : 'lg:hidden'}
                    />
                  </>
                }
              />
            </div>
          </header>
        )}

        {shell.afterHeader}
        <InAppBrowserBanner />
        {langSuggestion && (
          <LanguageSuggestionBanner
            suggestedLocale={langSuggestion.suggestedLocale}
            messageInCurrentLang={langSuggestion.messageInCurrentLang}
            messageInSuggestedLang={langSuggestion.messageInSuggestedLang}
            defaultLocale={DEFAULT_LOCALE}
          />
        )}
        <main className="app-main">{children}</main>

        {/* ═══ Footer ═══ */}
        {shell.footer ?? (
          <AppFooter>
            <div className="app-footer-grid">
              {/* Col 1: About */}
              <div>
                <div className="text-sm font-semibold text-(--text-primary)">
                  {brand.name}
                </div>
                {brand.primary && (
                  <p className="mt-2 text-sm text-(--text-muted)">
                    {siteConfig.description}
                  </p>
                )}
              </div>

              {footerGroups !== undefined ? (
                footerGroups.map((group) => (
                  <div key={group.label}>
                    <h4 className="app-footer-col-title">{__(group.label)}</h4>
                    {group.items.map((item) => (
                      <Link
                        key={item.url}
                        href={item.url}
                        className="app-footer-link"
                      >
                        {__(item.label)}
                      </Link>
                    ))}
                  </div>
                ))
              ) : (
                <>
                  {/* Col 2: Categories */}
                  {categories.length > 0 && (
                    <div>
                      <h4 className="app-footer-col-title">
                        {__('Categories')}
                      </h4>
                      {categories.map((cat) => (
                        <Link
                          key={cat.slug}
                          href={{
                            pathname: '/category/[slug]',
                            params: { slug: cat.slug },
                          }}
                          className="app-footer-link"
                        >
                          {cat.name}
                        </Link>
                      ))}
                    </div>
                  )}

                  {/* Col 3: Quick Links */}
                  <div>
                    <h4 className="app-footer-col-title">
                      {__('Quick Links')}
                    </h4>
                    <Link href="/blog" className="app-footer-link">
                      {__('Blog')}
                    </Link>
                    <Link href="/portfolio" className="app-footer-link">
                      {__('Portfolio')}
                    </Link>
                    <Link href="/showcase" className="app-footer-link">
                      {__('Showcase')}
                    </Link>
                    {storeInstalled && (
                      <Link href="/store" className="app-footer-link">
                        {__('Store')}
                      </Link>
                    )}
                    <Link href="/search" className="app-footer-link">
                      {__('Search')}
                    </Link>
                  </div>
                </>
              )}

              {/* Col 4: More */}
              <div>
                <h4 className="app-footer-col-title">{__('More')}</h4>
                {publicNavigation.showRss !== false && (
                  <Link
                    href={apiRoutes.feedBlog}
                    className="app-footer-link inline-flex items-center gap-1"
                  >
                    <Rss className="h-3.5 w-3.5" />
                    {__('RSS Feed')}
                  </Link>
                )}
                {publicNavigation.showAdminLink !== false && (
                  <Link href={adminRoutes.home} className="app-footer-link">
                    {__('Admin')}
                  </Link>
                )}
                <CookieSettingsButton className="app-footer-link" />
              </div>
            </div>

            <div className="app-footer-bottom">
              <span>
                &copy; {new Date().getFullYear()} {brand.name}
              </span>
              {publicNavigation.showFrameworkCredit !== false && (
                <span>{__('Powered by Indigo')}</span>
              )}
            </div>
          </AppFooter>
        )}
        {shell.afterFooter}
        <DeferredGlobalUI
          {...shell.globalUi}
          socialProviders={configuredSocialProviders()}
          cookieConsent={{
            privacyPolicyUrl: '/privacy-policy',
            cookiePolicyUrl: '/cookie-policy',
          }}
        />
      </div>
    </PageConsentProvider>
  );
}
