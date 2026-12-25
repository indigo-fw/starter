# Config — AGENTS.md

Config files are the extension points for this template. Most new features are added here, not in core or server code.

## How to Add a New Content Type

1. Add config entry in `src/config/cms.ts`
2. Post-backed types: auto-registered via `cms_posts.type`. Others: create table + router
3. Add admin section page
4. Post-backed types render automatically from `postType` and `urlPrefix`; register a renderer in `src/app/(public)/[...slug]/register-renderers.tsx` for other types
5. Declare `sitemapSlug` for the default CMS reader, or an explicit `sitemapConfig` for another source

## How to Add a New Taxonomy

1. Add declaration in `src/config/taxonomies.ts`
2. Simple (name+slug): reuse `cms_terms` table, create router scoped to new taxonomyId
3. Rich (custom fields): create dedicated table + router, set `customTable: true`
4. Add to `cms_term_relationships` with new taxonomyId discriminator
5. Add admin UI input component + wire into PostForm
6. Add content type entry in `cms.ts` if it has a public detail page
7. Update catch-all route + sitemap

## How to Add a New Shortcode

1. Create component in `src/core/components/shortcodes/` (or project-specific location)
2. Register in `src/config/shortcodes.ts` — add to `SHORTCODE_COMPONENTS` map
3. Core's `ShortcodeRenderer` accepts `components` prop (no core edit needed)

## How to Add a New Dashboard Widget

**Module-contributed (auto-registered):** Add `dashboardWidgets` entry in `module.config.ts` with id, name, from, label, colSpan, minSpan, maxSpan, defaultVisible. Run `bun run indigo:sync`. Component must accept `{ dragHandle?: ReactNode }`.

**Project-level (manual):** Add `DashboardWidgetDef` + component to `PROJECT_WIDGETS` / `PROJECT_WIDGET_COMPONENTS` in `src/config/dashboard-widgets.tsx`. Project entries override module entries with the same id.

## Project Slots of Shared Pages

Change these files, not the pages that use them: `public-shell.tsx` (header, footer, consent provider and extras of the public pages), `dashboard-home.tsx` (top of the administration), `user-notice.tsx` (block and warn dialog), `user-detail-panels.tsx` (sections of an account), `llms-text.ts` (text of `/llms.txt`), `hidden-routes.ts` (template pages the project does not offer), `mcp-tools.ts` (agent tools to hide or list first).

## Request Pipeline

`src/config/proxy.ts` adds project rules to `src/proxy.ts`: CSP hosts, page policies, public files, hidden pages, handlers of old addresses. It loads on every request, so import heavy code inside `handle`.

## Sign-in Setup

`src/config/auth-options.ts` adds project parts to `src/lib/auth.ts`: plugins, password check, extra providers, session options. See `core/lib/auth/project-auth.ts` for the order. Keep `satisfies ProjectAuth`: an annotation would hide the plugin endpoints from the callers.

## Own Routes and Routers

`src/config/pathnames.ts` lists the public paths of the project, `src/config/trpc-routers.ts` its tRPC routers. Both are merged into the shared `src/i18n/routing.ts` and `src/server/routers/_app.ts`, which stay unedited.

## Infrastructure Config

`src/config/infra.ts` — DB pool size, audit log retention. Edit per project (no .env needed).

## Health Checks

`/api/health` checks: database (SELECT 1), redis (PING), memory (heap > 512MB = error), queue (email backlog > 100 = error). Modules contribute via `registerHealthCheck()`.

`/api/health?action=<name>` answers 503 when one service is down, for uptime monitors. Modules register such an action with `registerHealthAction()` from `@/core/lib/api/health-actions` in a file named in their `serverInit`.

## Error Monitoring

`src/config/monitoring.ts` — optional. Call `setMonitoringProvider({ captureError, captureWarning? })` at server startup. The core logger automatically forwards `error()` and `warn()` calls to the provider. Zero-cost when not configured. See file for Sentry and Axiom examples.

## How to Add a Custom Field Type

Core's `CustomFieldsEditor` accepts optional `fieldRenderers` prop — pass custom renderers to override/extend built-in types. No core edit needed.

## Email Branding

`src/config/deps/email-deps.ts` — calls `setEmailDeps()` to wire DB branding lookup + template overrides to the core email engine. Imported as a side-effect in `server.ts` before starting the email worker. Customize branding by editing the `getBranding()` function (queries `cmsOptions` for site name, logo, brand color, etc.).

## SEO & Metadata

**Site config** (`src/config/site.ts`):
- `seo.defaultOgImage` — fallback OG image for pages without featured image (path relative to `public/` or absolute URL)
- `social.twitter` — Twitter/X handle for `twitter:site` meta tag (e.g. `'@indigo_fw'`). Empty = omitted.

**Content type fields** (`src/config/cms.ts` → `postFormFields`):
- `featuredImage: true` — show featured image picker
- `jsonLd: true` — show manual JSON-LD override field

**Canonical URLs:** `src/config/canonical-init.ts` wires `setCanonicalConfig()` with site URL + locale config. Imported as side-effect where canonical URLs are built.

SEO uses canonicalLocalePath from lib/locale.ts so localized homepages do not
advertise a redirecting trailing slash. Keep the ordinary UI localePath unchanged.

## Theme Modes

`src/config/site.ts` → `theme.modes` is the ordered list of renderable themes the **public** theme switcher offers. The first entry is the default theme.

- **2+ entries** — the switcher renders. If the list contains both `'light'` and `'dark'`, a `'system'` (follow-OS) state is also offered and becomes the default. `'system'` is a runtime *state*, not a mode — it is implicit and must never be listed in `modes`.
- **1 entry** — that theme is forced: `<ThemeToggle>` renders nothing, `setTheme()` is a no-op (e.g. `modes: ['dark']` → dark-only).

No flash: the pre-hydration `<head>` script in `src/app/layout.tsx` resolves the same rule before paint. `isThemeSwitchEnabled()` (`core/store/theme-store.ts`) is the helper for "should the switcher render"; the store also exposes `cycleTheme()`. The admin dashboard always keeps its own independent light/dark switcher, regardless of this setting.

Adding a *new* theme beyond light/dark is config-ready (`modes` takes any string) but also needs a CSS theme block and a branch in the store's `applyTheme()` — the token system currently renders only `light` and `html.dark`.

## Sitemap

Default CMS fetchers come from core/lib/seo/cms-sitemap.ts and declared post types.
Indexability, real translation groups and explicit locale-independent mode are
documented in core/lib/seo/SITEMAP_NOTES.md. Never invent missing translated slugs.

`src/app/sitemap.ts` combines declared CMS readers, static pages and generated module fetchers through `generateSitemap()`. **Module** content declares `sitemapFetchers: [{ name, from }]` in its `module.config.ts`; never hard-import optional schemas into the sitemap. Language alternatives require actual available translations, and x-default requires a real default-language member.

## Public Navigation

`public-navigation.ts` overrides primary links and footer groups. Undefined keeps
template defaults; an empty array hides the collection. A configured primary
collection feeds desktop and mobile and takes precedence over CMS menus. Optional
module requirements use the generated build inventory, never hard imports or
permission bypasses. Cookie settings remain available. Read
core/lib/NAVIGATION_NOTES.md for locale, CMS-menu and responsive behavior.

## Maintenance Tasks

Register project-specific cleanup tasks in `src/server/jobs/maintenance/index.ts` via `registerMaintenanceTask()`. Core runs all registered tasks daily at 3 AM via the cron registry. Each task catches its own errors independently.

## Cron Jobs

Register in `server.ts` via `registerCronJob({ name, pattern, handler })` before calling `startCronScheduler()`. Core handles BullMQ repeatable jobs vs DB-queue fallback automatically.

## Store Pricing Rules (Totals Collectors)

`src/config/store-pricing.ts` — project-owned totals collectors for the store checkout
(`registerTotalsCollector`; built-ins: subtotal=0, auto-discount=95, coupon=100, shipping=200, tax=300).
Authenticated checkouts seed `ctx.extensions.userId` + `ctx.extensions.orgId`, so collectors can consult
entitlements. Shipped example: member discount — set `storeDiscountPercent: 10` in a plan's `features`
map (`config/plans.ts`) and subscribers on that plan get 10% off store orders. Add loyalty points, gift
cards, bundles the same way — no core edits.

Project-wide server setup belongs in server-init.ts:initProjectServer. Both the custom server and Next.js Node instrumentation await it before optional module initializers; failures propagate and prevent startup. Keep it independent of optional module code, idempotent across bundles and free of client imports. Privacy guards that protect project identity/finance archives must not depend on chat or another optional module being installed.
