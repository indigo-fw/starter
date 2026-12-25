# App Routes — AGENTS.md

## i18n Routing

Proxy-rewrite with locale prefix — no `[locale]` route segment. Default locale (`en`) has no prefix; others get prefix (`/de/blog/post`). `src/proxy.ts` strips prefix and sets `x-locale` header.

**Link component:** `import { Link } from '@/components/Link'` — unified for all public links. Auto-detects: static routes, CMS slugs, `cms://` protocol, object hrefs, external URLs.
- Static: `href="/blog"`. Dynamic: `href={{ pathname: '/category/[slug]', params: { slug } }}`
- CMS: `href="/about-us"` (auto-resolved) or `href="cms://about-us?lang=de"`
- Passthrough (API, `/dashboard`, external): auto-detected, no locale prefix
- String URLs for computed paths: use `localePath()` from `@/core/lib/i18n/locale`
- Router hooks (`useRouter`, `redirect`): from `@/i18n/navigation`
- Core components: use `next/link` or `@/core/components/CmsLink` (can't import `@/components/Link`)
- **New public route:** add entry in `src/config/pathnames.ts` (framework routes: the pathnames map of `src/i18n/routing.ts`)
- **New locale:** add to `LOCALES` + `LOCALE_LABELS` in `src/lib/constants.ts`

**Tradeoff:** `x-locale` via `headers()` makes all public pages dynamic (no ISR/SSG). Acceptable for DB-driven CMS.

**Locale detection & cookie:** `localeDetection: false`: no Accept-Language auto-redirect (SEO-safe). `preferred_locale` cookie stores the user's choice (a locale-prefixed visit stores it only for a visitor without any preference, see `core/lib/i18n/locale-preference.ts`; proxy redirects unprefixed URLs to it). Must stay whitelisted as "Strictly Necessary" in the consent tool. Registered users also persist to `user.lang` via `auth.setPreferredLocale`.

## Content Locale Fallback

Per-type `fallbackToDefault` in `src/config/cms.ts`: `true` (page, blog, category, portfolio, showcase) falls back to `DEFAULT_LOCALE` with `isFallback: true` + noindex metadata; `false` (tag) 404s.

- **Detail pages** (`getBySlug`): requested locale → DEFAULT_LOCALE if allowed → `isFallback` flag. `core/lib/seo/fallback-metadata.ts` sets noindex + canonical to the default-locale URL.
- **List pages** (`listPublished`): `mergeWithLocaleFallback()` from `@/core/lib/i18n/locale-fallback` — dedupes by `translationGroup` when present. Sitemaps query the DB directly (no fallback pollution).
- **Translation grouping** (`src/core/lib/content/sync.ts`): same slug across locales auto-groups by `translationGroup` UUID; different slugs need `translationOf: en-slug` frontmatter. Groups power LanguageSwitcher slug mapping + hreflang.

SEO sibling reads use `{ indexableOnly: true }`; default sibling reads retain
published noindex pages for navigation. A current noindex record emits no language
alternatives. Read `(public)/[...slug]/SEO_NOTES.md` before changing either path.

## Catch-All Route (`[...slug]`)

Renderer registry pattern: `renderer-registry.ts` + `register-renderers.tsx`. Declared post-backed types use `post-renderer.tsx` automatically; other types register a renderer. Supports preview via `?preview=<token>`.

## Auth Proxy

`src/proxy.ts`: Dashboard auth paths (`/dashboard/login`, etc.) allowed without session. Other `/dashboard/*` redirects to login. `/account` and its localized forms require a valid session and obey the same email verification grace period. Keep API and dashboard routes unprefixed. Robots and sitemap routes retain host validation and skip locale negotiation.

**Project rules** (extra CSP hosts, own page policies, public files, hidden template pages, handlers of old addresses) go to `src/config/proxy.ts`, never into `src/proxy.ts`. They run after the host check, rate limits and sign-in gates. The contract is `src/core/lib/site/project-proxy.ts`.

## PostForm Panels

Reorderable via dnd-kit, hideable via config. Draggable between main/sidebar columns. Definitions in `src/config/post-form-panels.ts`. Order/visibility in user preferences. Config-gated panels (`featuredImage`, `jsonLd`) controlled by `postFormFields` in `src/config/cms.ts`.

## CSP and theme hydration

Keep script unsafe-eval restricted to NODE_ENV=development. Production and test page policies require nonces for inline scripts and must not allow unsafe-inline or unsafe-eval. The theme script alone suppresses the expected nonce-attribute hydration warning because browsers hide that attribute after parsing; verify its live nonce property still matches the response CSP. Do not extend this suppression to hide other content mismatches.
Forward the generated CSP and nonce to the page renderer and send the same values to the browser, including on localized rewrites.

Default public header/mobile/footer links to optional modules must use generated INSTALLED_MODULE_IDS, not hard-coded availability or admin permission entries. Presence never grants backend access; customer-authored CMS menus remain customer content. Navigation metadata comes from scripts/indigo/module-navigation.ts.
