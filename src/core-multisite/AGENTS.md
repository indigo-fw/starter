# core-multisite — AGENTS.md

Multi-tenant site isolation using PostgreSQL schema-per-site. Customers of different sites are isolated; this is not the shared-identity model.

Brands that share one customer identity in one deployment use core registered sites instead (src/core/lib/site, INDIGO_SITES); do not combine the two modes. The proxy now drops client-supplied x-site-* headers, so header readers here only ever see proxy-set values. 
Site schemas are reached only through `withSiteSchema(schemaName, (tx) => ...)` in lib/schema-manager.ts: one transaction with a transaction-local search_path (`site_x, public`), so it cannot leak to other requests on the pool and ends on commit, rollback or error. Only queries through that `tx` are site-scoped; the global `db` and `withScope` never route queries. A missing schema throws instead of falling through to public. The old pool-wide setSiteSearchPath/resetSearchPath/applySiteSearchPath/resetSiteSearchPath were removed (2026-10-24, breaking; they had no callers). Real PostgreSQL proof: __tests__/site-schema-scope.db.test.ts.

Site schemas hold only the per-site tables (lib/site-tables.ts, DEFAULT_SITE_TABLES: editorial CMS content, its taxonomy, menus, media, translations, custom fields, revisions and authors). Customers, organizations, comments, reactions, forms, store data and every table with an account write fence stay shared in public, because account erasure and export hooks only cover public. Their DDL is a separate migration set in `drizzle-sites/`, generated per project by `bun run db:generate:sites` (lib/site-migrations-generate.ts, dev time, needs drizzle-kit) from the shared drizzle-kit snapshots: per-site tables are re-homed into the reserved placeholder schema `indigo_site`, foreign keys into the set stay inside the site and all others point at public. The generator fails closed on a shared table referencing a per-site one, fenced tables, shared sequences, renames of per-site tables, custom shared statements touching them (acknowledge in drizzle-sites/meta/acknowledged.json) and shrinking the set while public still has the table. lib/site-migrations.ts applies the set in one transaction per schema under an advisory lock, with a hash-checked `__indigo_site_migrations` journal, refuses statements that could change public, and mirrors the public copies' triggers (search vectors) onto the site tables; those triggers call the shared public functions, so dropping such a function needs the site triggers dropped first. Real PostgreSQL proof: __tests__/site-migrations.db.test.ts. Remaining gaps: renames need add, copy, drop; site copies are outside erasure/export by design of the table choice; application code reads site tables only through withSiteSchema. Site clone (sites.clone) uses cloneSiteSchema: one REPEATABLE READ transaction takes the target's migration lock, refuses an existing target, a source on different per-site history (run db:migrate:sites first) and source tables outside the per-site set, creates the target through the runner, copies tables parents first along their foreign keys with explicit columns and checks every row count; any error removes everything including the schema, and the router then deletes only the site row (never the target schema, which may not be its own). Proof: __tests__/site-clone.db.test.ts.

## Architecture

- Each site gets its own PG schema (`site_abc.cms_posts`, etc.)
- Shared tables in `public`: `user`, `session`, `sites`, `site_domains`, `site_members`
- Proxy resolves domain → site → sets `x-site-id` header
- Core's `withScope`/`getScope`/`getScopedKey()` carries site context through request
- All caches, Redis keys, WS channels, BullMQ jobs auto-scoped

## Request Flow

1. Proxy calls `applySiteHeaders(request)` → `x-site-*` headers
2. tRPC `createContext` calls `extractSiteContext(headers)` → `{ siteId, schemaName }`
3. Context carries `siteSchema`; procedures read site tables with `withSiteSchema(siteSchema, (tx) => ...)`
4. `withScope(siteId, ...)` wraps the handler: caches, Redis keys, channels and jobs are scoped; queries are not

## Site Lifecycle

`create → ACTIVE ↔ SUSPENDED → soft-delete → restore or hard-delete (irreversible)`

## Key Files

Non-obvious: `lib/site-resolver.ts` caches domain→site lookups in-memory; domain verification is background DNS TXT checking (`jobs/dns-verification.ts`); site lifecycle ops have a CLI (`lib/cli.ts`, prints usage); client code uses `hooks/useSitesApi.ts` instead of `as any` casts.

## Single-Site Compatibility

Without this module: `getScope()` returns `null`, `getScopedKey('foo')` returns `'foo'`, `search_path` stays on `public`. Zero overhead.
