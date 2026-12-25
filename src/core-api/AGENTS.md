# core-api — AGENTS.md

Org-scoped REST API with key management, scopes, rate limiting, and usage metering.

**Project owns:** v2 REST endpoints (`app/api/v2/`), admin/account pages, `config/deps/api-deps.ts`, project-specific scope registration.

## DI (`setApiDeps()`)

`resolveOrgId`, `deductApiCallToken` (optional metering via core-subscriptions).

## Key Statuses

`active` → `expiring` (rolled, still works until `expiresAt`) → `expired` (maintenance task) / `revoked` (immediate, permanent).

Authenticated API keys require one current owner or admin membership for the creator in the key's organization. A ban, guest account, erasure fence or automation policy denial blocks use. Organization edits use the actor write fence and lock the current role and membership inside the transaction. Creation, rotation and scope changes check automation policy in that transaction. The active cap and staff filters account for actual expiry before maintenance. A rotation keeps the original expiry on the replacement and limits the old key's grace period to that deadline. A zero-hour grace revokes the old key immediately.

## Scope System

Extensible registry via `registerApiScopes([{ id, label, module }])`. Core registers CMS scopes. `null` scopes = superkey. `[]` = no access.

## v1 vs v2

- **v1** (`/api/v1/`): global API key, read-only CMS, free (stays in core)
- **v2** (`/api/v2/`): org-scoped Bearer auth, scope-checked, rate-limited, metered (requires this module)

## Wiring

1. Create `config/deps/api-deps.ts` with `setApiDeps()` + `registerApiScopes()`
2. Create v2 routes using `withApiV2Route()`
3. Other modules register scopes in their `serverInit`

API-key privacy hooks use stable named registrations so custom-server initialization and Next.js export/erasure routes share them without duplicate execution. Keep the template and project deps registration in sync.
