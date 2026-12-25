# Core — AGENTS.md

`src/core/` is a git subtree from `indigo-fw/core`. Do not modify per-project.

```bash
git subtree pull --prefix=src/core git@github.com:indigo-fw/core.git main --squash
git subtree push --prefix=src/core git@github.com:indigo-fw/core.git main
```

## Core vs Project Boundary

**Core owns:** reusable CMS infrastructure — CRUD helpers, hooks, shared components, types, RBAC, storage, CSS tokens, lib utilities, MDX compiler, content sync, email engine, RSS/sitemap, search triggers, cron/maintenance registries, scheduled publishing, health check, cookie consent, web push.

**Project owns:** `src/config/`, `src/server/`, `src/app/`, `src/components/`, `content/`.

## Import Rules

- Project imports from `@/core/*`
- Outside `@/core/*`, core may import only the names in `CORE_IMPORTS` of `scripts/__tests__/import-check.test.ts`, which fails on any other: the database and its schema, tRPC, `@/lib` helpers, `@/config/site`, `@/config/monitoring` and two generated files. A project must keep what these files export
- Core components needing project data accept it via **props** (not config imports)
- Feature-gate: `setPlanResolver()` DI — project calls once in `plans.ts`
- Module hooks: type-safe via `HookMap` (`src/core/lib/module/module-hooks.ts` — signatures + JSDoc live there). Event ownership follows the *emitter* (see Module decoupling below)
- WS channel auth: `registerChannelAuthorizer(fn)`
- Schema overrides: modules declare `overridableSchema` in `module.config.ts`; project extends at `src/schema/overrides/`

### Signup & org lifecycle hooks

`user.created` (fired by `handleUserCreated` in `src/lib/auth-hooks.ts`) and `org.created` (auth-hooks + organizations router) let modules do per-signup/per-org setup from their deps files — auth/org code never imports module schemas.

**Every module that stores personal data must also register `user.anonymize` (scrub it) and `user.export` (add it to the portability bundle).** Core only knows `user`/`session`/`account`; without these, an erasure request leaves module PII in place and an export silently omits it. Both run through `runGuard`, so a throwing handler aborts loudly instead of reporting a success that didn't happen. Signatures + JSDoc: `src/core/lib/module/module-hooks.ts`. Handler errors are logged and never fail signup (`Promise.allSettled`). Worked examples: `support-deps.ts` (guest-chat linking), `subscriptions-deps.ts` (reverse trial), `payments-deps.ts` (billing profile).

Privacy hooks must use registerHook's stable { id: 'module.event' } option. Named hooks share a bounded process-wide registry across the custom server and Next.js bundles; repeated names replace rather than duplicate effects. Anonymous hooks retain local-module behavior. The returned disposer removes only its own registration; clearHooks also clears named entries. See src/core-chat/PRIVACY_NOTES.md for account export and erasure limits.

## Module decoupling (so `indigo remove <module>` stays clean)

Verified 2026-07 by a clean-room `init -- -y --modules recommended` run (10 modules removed): the pruned install typechecks clean and serves 200s. The mechanisms that make removal mechanical:

- **Header widgets**: modules contribute header-area components via `layoutWidgets: [{ slot: 'header', name, from }]` → generated `HEADER_WIDGETS` in `src/generated/module-widgets.ts` (e.g. core-store's `CartWidget`). Never hard-import module components in `layout.tsx`.
- **Sitemap fetchers**: modules declare `sitemapFetchers: [{ name, from }]` → generated `MODULE_SITEMAP_FETCHERS` in `src/generated/module-sitemap.ts`, spread into `src/app/sitemap.ts`'s `CONTENT_FETCHERS`. Never import module schemas in `sitemap.ts`.
- **Hook-event ownership rule**: an event belongs in the `HookMap` of whoever *emits* it. Events fired by always-present code (auth router, ws server, organizations router) but consumed by optional modules are **core-owned** — `attribution.capture`, `payment.conversion`, `ws.message`, `feature.require` live in core's `HookMap`. A module-owned declaration for a core-emitted event breaks typecheck the moment the module is removed.
- **`projectFiles` must be exhaustive**: every page/config/test a module scaffolds into project space (including client components next to pages, `__tests__`, and `config/*` files) must be listed, or removal orphans them with dangling imports. When adding a scaffolded file to a module, add it to `projectFiles` in the same commit.
- **Optional-module imports in scripts**: use computed specifiers + try/catch (see `scripts/indigo/personas.ts`, init's MCP-key minting) so typecheck passes on installs without the module.

- **Content slots**: modules contribute components to named slots via `contentSlots: [{ slot, name, from }]` → generated `src/generated/content-slots.tsx` (`CONTENT_SLOTS` + `<ContentSlot>`; special slot `showcase-comments` re-exports `useShowcaseComments` with an inert fallback). This is how core-comments reaches PostDetail/ShowcaseDetail/ShowcaseFeed without hard imports.
- **`org.created` hook**: fired by `auth-hooks.ts` (personal org at signup) and the organizations router; core-payments' handler in `payments-deps.ts` seeds the billing profile. No always-present file imports payment schemas.

### Remaining debt

Private account media archives use user.export.assets as a named guard. Await
each authorized private source and never silently omit missing/changed files.
Read lib/analytics/ACCOUNT_ARCHIVE_NOTES.md before extending export or cleanup.

- **core-payments + core-subscriptions are `required: true` primitives** (enforced in the init picker and `indigo remove`): core code still depends on them — `src/core/components/TokenBalance.tsx` uses `trpc.billing`, and `src/config/pricing.ts` is typed by subscription plan types. Making them truly optional means a token/billing DI seam in core; until then the picker keeps them automatically.

## Shared Utilities — Use These, Don't Reinvent

Before writing a helper, check whether core already ships it. The inventory is
the code, not this file — look it up live:

- **Where to look:** category barrels — `src/core/crud/index.ts` (CRUD, slugs,
  pagination, revisions, export), `src/core/lib/<area>/` (content, i18n, seo,
  email, infra, consent, mcp, module), `src/core/components/`, `src/core/hooks/`.
  Every export carries JSDoc; `bun run indigo map src/core` renders the full map.
- **Categories that exist** (so you know to look before reinventing): CRUD +
  admin-list helpers · slug utilities · shared router Zod schemas · content
  pipeline (markdown⇄html, MDX compile, `%VAR%` resolution, content sync) ·
  locale fallback · `cms://` link resolution · audit/webhook/email/push/logging
  infra · `withApiRoute` REST wrapper · RSS/sitemap/canonical/JSON-LD builders ·
  registries (cron, maintenance, scheduled publish, health checks) · consent,
  pagination, skeleton/avatar components · `useConfirm`/`useAlert`/`usePrompt`
  dialogs · memory telemetry (`registerMemoryStat`) · session invalidation ·
  build info (`getBuildInfo`).

Non-obvious constraints (these *don't* live in JSDoc):
- Never inline a slug regex — `slugify()`/`ensureSlugUnique()` exist and are DB-aware.
- `resolveContentVars()` has a fast path that skips work when no `%` is present — don't pre-filter.
- CMS-link resolution is LRU + Redis pub/sub invalidated — never cache resolved links yourself.
- `logAudit()`/`dispatchWebhook()`/`sendNotification()` are fire-and-forget by design; they log their own errors.
- Use `enqueueEmail`/`enqueueTemplateEmail` — never a direct send. **Bulk mail** (anything not password-reset/verification/receipt shaped) must pass `{ userId, channel }`: that gates on the user's opt-out, attaches RFC 8058 one-click headers, and exposes `{{unsubscribeUrl}}` to the template. Transactional mail passes neither and is never suppressed.
- Storage keys: `resolveUniqueKey()` before writing a user-named file — never prefix a timestamp to dodge collisions. `upload()` takes `{ contentType }`; pass it whenever you know the real type, or object stores serve `application/octet-stream` and browsers download instead of render.
- `updateWithRevision()` runs snapshot + redirect + `doUpdate` in ONE transaction — use the `tx` it hands `doUpdate`, never open a nested `db.transaction()`.
- `isDuplicateKeyError(err)` (`@/core/crud`) is the only way to detect a unique violation — Drizzle wraps the driver error, so `err.code` sits on `err.cause`.
- Every long-lived Map/Set: eviction path + `registerMemoryStat('name', () => size)` (`@/core/lib/infra/memory-stats`) — it shows on `/api/health` and the 5-min memory heartbeat.
- `createLogger()` only in server/core code (lint-enforced `no-console`); `throw markLogged(err)` after logging with context so the queue's catch-all doesn't log it twice.

## Translations

Coded-route language alternatives must reflect published, indexable overrides,
not every configured UI locale. Use lib/seo/page-locales.ts and read
lib/seo/CODED_PAGE_NOTES.md; never invent x-default for an unavailable default page.

```typescript
// Admin components:
const __ = useAdminTranslations();    // from '@/lib/translations'
// Public components: reads the public catalogue through IntlClientProvider
// (root and dashboard layouts); filled English outside it or for missing keys:
const __ = useBlankTranslations();    // from '@/lib/translations'
// Server components:
const __ = await getServerTranslations(); // from '@/core/lib/i18n/translations-server'
// All user-visible text must be wrapped: {__('Users')}
// Text defined in data or config: mark it for extraction and translate at render:
const _d = dataTranslations('General'); // from '@/core/lib/i18n/data-translations'
const PLANS = [{ cta: _d('Start Free Trial') }]; // later: {__(plan.cta)}
```

Files under `src/config/` and module templates under `_templates/app/dashboard/` or `_templates/components/admin/` go to the admin catalogue. A config file whose text public pages render (a plan catalogue, a pricing FAQ) adds the line `// i18n-catalogue: public` so the extractor writes its keys to the public catalogue.

Message chunks keep strings that only one area renders (chat) out of the catalogue every page ships. A project lists the area's source prefixes in `locales/chunks.json` (`{ "chat": ["src/core-chat/", "src/app/(public)/chat/"] }`); `bun run i18n` (or `bun scripts/i18n/po-to-json.mjs`) writes the key manifest from PO references, the root layout drops those keys, and the area's layouts or pages add them back with `<MessageChunk name="chat">` from `@/core/components/MessageChunk`. Wrap every public surface that renders the area's client components before adding the config, or their text falls back to English. The dashboard always receives the whole catalogue.

Never build a sentence from fragments around a value or a link ("Page" + n + "of" + total, "I agree to the" + link + "and" + link). Use one message with named placeholders, `__._n('%d comment', '%d comments', count)` for counts, and `withElements(__('I agree to the {terms} and {privacy}', slots('terms', 'privacy')), { terms: <Link/>, privacy: <Link/> })` from `@/core/lib/i18n/elements` when links or bold text sit inside the sentence. Plurals compile to ICU "one" and "other" only, so translations must read correctly with any count in "other". Public client components format dates, numbers and relative times with `usePublicLocale()` from `@/core/lib/i18n/IntlClientProvider`, never a hard-coded 'en'.

## CSS Architecture

- **Token layers:** `tokens.css` → `tokens-public.css` → `tokens-admin.css`. All colors via design tokens
- **Class naming:** layout `app-*`, dashboard `dash-*`, module prefix (`support-chat-*`), components no prefix (`.btn`)
- **OKLCH:** `oklch(L C var(--brand-hue) / alpha)` works for custom CSS with hue variables. `oklch(from ...)` does NOT work (Lightning CSS limitation). Tailwind's `/80` opacity modifiers are fine (compile to `color-mix()` which works correctly)
- **Dark mode:** prefer tokens from `tokens.css` — avoid `html.dark` in component CSS (a few legacy exceptions exist in editor-styles.css)
- **Layout:** `.app-container` (80rem). Never use Tailwind's `container`
- **To rebrand:** change hues in `tokens.css` (`--brand-hue`, `--accent-hue`), override in public/admin token files

Modules may declare microphoneRoutes for same-origin microphone use. next.config expands those paths for configured locales; undeclared routes remain denied. Declare only actual capture routes, never a global wildcard. Browser permission and authenticated operation checks still apply.

Private media must use a private storage boundary, never a public StorageProvider URL with an obscure prefix. The filesystem primitive in storage/private.ts has no URL method; callers enforce access and retained-reference checks. See storage/STORAGE_NOTES.md for its tested limits and integration gaps.

DB queue claims use renewable owner tokens; terminal writes and stale recovery must remain guarded against lease replacement. Handler cancellation is cooperative and does not replace domain idempotency or financial reconciliation. See lib/infra/DB_QUEUE_NOTES.md for upgrade order and tested limits.

Account erasure commits a durable write fence before banning/revoking sessions and invoking scrubbers. Revoke owned OAuth clients, password reset links and sent invitations with the sessions. Match incoming invitations only to the exact verified address. Failed cleanup leaves a blocked pending account for explicit same-mode operator retry under Users. Unclassified and migration fences are ineligible. Trusted cleanup updates use withUserErasureWrite for that one subject; do not expose the bypass to APIs. New personal-data modules need write-guard coverage as well as privacy hooks. See core-chat/PRIVACY_NOTES.md for current coverage and incomplete erasure gates.

Account erasure runs user.anonymize.prepare after the durable account fence and session revocation, before any user.anonymize graph scrubber. Private archive modules use preparation while ownership parents still exist; a failed preparation stops destructive module guards and completed-deletion confirmation. Keep both stages fail-closed and retryable.

PostgreSQL clients use core/lib/infra/postgres.ts:createPostgresClient so every pooled session and raw timestamp decoder follows the UTC storage convention. Do not change server/database defaults or rewrite historical timestamps as part of client setup. See src/core/lib/infra/POSTGRES_NOTES.md.

Project-specific optional-module integrations belong in indigo.project.json, not customer-only edits to shared module manifests. Declarations own private TypeScript files and required modules; sync/profile checks validate them and removal refuses a declared dependency before mutation. See scripts/indigo/PROJECT_INTEGRATIONS_NOTES.md.

Numeric migration checkpoints validate fixed snapshot identity and lossless atomic-prefix counters in lib/migration/snapshot-checkpoint.ts. Actual prefix verification and source/privacy scope remain the runner's responsibility; see lib/migration/MIGRATION_NOTES.md.

Module-owned post-schema SQL uses append-only databaseMigrations manifests with pinned bytes/SHA-256. Keep paid safeguards in their paid subtrees. Sync validates all files; db:migrate checks receipts before ORM work, applies owned SQL after tables, and startup only checks readiness. Never edit applied owned SQL or existing Drizzle history. See lib/module/DATABASE_NOTES.md.

API limiter counters are scoped by trusted window and maximum as well as client IP. General proxy traffic must not spend the tighter authentication policy budget. Keep each policy limit, expiry and bounded-memory eviction intact.

Guarded private publication uses createGuardedPrivateBlobStore with borrowed-transaction lifetime checks in both reservation and publication phases. Optional resource advisory locks precede private-blob locks; never acquire higher-order domain locks from the callback. Reads still require caller authorization. See storage/STORAGE_NOTES.md.


Authoritative lifecycle fields are immutable server evidence, separate from user creation, auth links and site membership. Keep signup database writes atomic and auth email effects after commit. Borrowed adult access must use its explicitly registered transaction callback without a root fallback. Read lib/auth/USER_LIFECYCLE_NOTES.md before changing these paths.

Shared modal focus, Escape, scroll and temporary layers belong in hooks/useOverlay.ts.
Read hooks/OVERLAY_NOTES.md before changing it. A portaled wrapper uses
data-overlay-root when its dialog role is on an inner panel.

Consent callbacks describe explicit UI choices, never hydration or cookie proof.
Withdrawal has its own callback; read lib/consent/CONSENT_NOTES.md.
