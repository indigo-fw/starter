# Registered sites and shared identity

Free core, added 2026-10-23. Several brands (sites) of one deployment share one customer identity, wallet and database. Separate businesses are separate deployments with their own database, secrets and INDIGO_SITES; they never appear in each other's registry and cannot take part in a handoff.

## Configuration

INDIGO_SITES is a JSON array of { id, name, origins }, read once per process. The first origin is the site's primary origin. Origins must be bare origins, https only in production, and every host may belong to one site. An invalid value fails startup. Without INDIGO_SITES the deployment is single-site and behaviour is unchanged.

## Resolution

The site comes from the Host header on the server (registry.ts, request.ts). X-Forwarded-Host is ignored because clients control it; the edge must pass the original Host. An unregistered host fails closed: the proxy answers 421 for pages and every /api path except /api/health, which probes call on internal hostnames (the matcher now covers all of /api), the tRPC and MCP contexts throw FORBIDDEN even if the proxy is bypassed, and the WebSocket upgrade is checked before authentication: a browser Origin must be a registered origin (a foreign Origin is refused even on a registered Host, which blocks cross-site WebSocket hijacking), and without an Origin the Host must be registered. This also lets a dedicated WebSocket port serve every site. The proxy drops every client-supplied x-site-* and x-indigo-site header and forwards only the server-resolved x-indigo-site. ctx.site carries the site in tRPC; it is absent in single-site mode.

## Membership

cms_site_members records the first authenticated visit to each site (tRPC context and handoff callback). One account row, many memberships. It carries an account write fence, is erased with the account and is exported.

## Sign-in handoff

Three Better Auth endpoints under /api/auth/site-handoff handle a switch. Start sets signed browser state on the destination. Authorize reads the live source session and stores a one-use code by hash for 60 seconds. Callback checks the state and consumes the code atomically. Both bind the exact registered destination origin, even for an alias. Callback also checks the source session before and after creating a new session and preserves a different signed-in destination account. A switch started on an older version must be restarted. Failed switches open the local login page. Only a matching signed state can supply a validated callback path.

With a session policy installed, the new session must qualify on its own. A refused session is revoked before a cookie is released. If a local challenge is required, the browser goes to the destination security page with its validated return path. The destination records membership on the first authenticated tRPC request after verification. Without a challenge the callback records membership directly.

## Group-wide rules

Bans, deletion and erasure act on the single account and therefore on every site. A password reset revokes all sessions on all sites. Logging out ends the current site's session only; ending every session uses the existing revoke-sessions endpoint.

## Request scope, per-brand links and jobs

With registered sites the resolved site id becomes the request scope (core/lib/infra/scope.ts) on the auth and tRPC routes (route-scope.ts, which answers 421 for unknown hosts like the proxy does) and on WebSocket messages (the socket remembers its site from the upgrade). Everything that already keys by getScopedKey (email template cache, stats cache, MDX compiler, content vars, canonical config) is therefore per brand, as is the email branding cache (one entry per brand). currentSite() returns the brand of the current scope; getServerAppUrl(), the unsubscribe link and email branding (site name and URL) use it before the deployment defaults, so a brand never shows another brand's name in mail.

Better Auth gets a dynamic base URL when sites are enabled: allowedHosts are the registered hosts and the fallback is BETTER_AUTH_URL or NEXT_PUBLIC_APP_URL. Better Auth derives the host from X-Forwarded-Host first, so the proxy pins X-Forwarded-Host and X-Forwarded-Proto to the registered origin on every forwarded request; a client cannot steer reset, verification or invitation links. Server-side api calls (auth.api.*) have no request and use the fallback. Invitation links use the inviter's brand.

Jobs keep the scope of the request that queued them: BullMQ producers add a reserved __indigoScope key to job data and createWorker restores the scope and strips the key before the processor runs; the DB task queue stores it in saas_task_queue.scope (migration 0068) and runs the handler inside it. Jobs queued outside a request stay unscoped.

The login page shows a "Continue with your <brand> account" link for every other registered site (SiteHandoffLinks, server component reading the proxy-set x-indigo-site header). It starts the one-use handoff with the login page's callbackUrl as the safe return path; in single-site mode it renders nothing.

Scope storage and email deps live on globalThis under Symbol.for keys because the custom server, Next.js instrumentation and each route bundle load separate module instances; a scope set in a route bundle must reach deps registered at startup. Email deps are registered in instrumentation.ts as well as server.ts, since mail rendered in a route (no Redis worker) used to fail with "Email deps not configured".

Refused WebSocket upgrades flush their HTTP status before closing. Under Bun 1.3.8 the custom server's raw upgrade socket drops that status, so clients see a closed connection instead of 403 or 421; the upgrade is refused either way, and Node delivers the status.
