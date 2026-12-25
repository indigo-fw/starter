/**
 * Next.js instrumentation entry point — runs once when the Next.js server
 * boots, in the same module context as the rest of the Next.js server bundle.
 *
 * We use this to initialize cache state (CMS link resolver + content
 * variables) on the SAME module instances that routers and SSR will use
 * later. Calling these from the custom `server.ts` (Bun-direct) instead
 * would create separate module instances, leaving the Next.js-side caches
 * with never-initialized publishers and silently breaking cross-instance
 * cache invalidation in multi-server deploys.
 *
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation
 */
export async function register() {
  // Only Node.js runtime — Edge runtime doesn't have access to the DB / Redis.
  // Keep the dynamic imports in a positive branch so the Edge compiler can
  // discard the entire Node-only dependency graph, including media workers.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Project privacy/setup must fail startup if unavailable, independently of optional modules.
    const { initProjectServer } = await import('@/config/server-init');
    await initProjectServer();

    // Register ALL module deps in the Next.js bundle context (RSC pages, tRPC
    // routers, and webhook routes read them, so they must run here — not just
    // from server.ts, whose Bun-direct module instances are separate). Covers
    // brand config, plans + billing mode/token packs, the payment webhook
    // handler registry, store totals collectors, etc. Idempotent: deps files
    // are side-effect modules, so double-loading (server.ts + here) is a no-op
    // within each context.
    try {
      const { initModuleDeps } = await import('@/generated/module-server');
      await initModuleDeps();
    } catch (error) {
      console.error('Failed to register module deps:', error);
      // Missing registrations must not leave routes serving with partial policy state.
      throw error;
    }

    // Email branding/template deps are core, not a module, so initModuleDeps
    // does not load them. Auth routes and tRPC render mail in this bundle when
    // no Redis worker takes the job; without this they fail with
    // "Email deps not configured".
    try {
      await import('@/config/deps/email-deps');
    } catch (error) {
      console.error('Failed to register email deps:', error);
    }

    // Preload content variables cache + subscribe to Redis pub/sub invalidation.
    try {
      const { preloadContentVars, initContentVarsSync } =
        await import('@/core/lib/content/vars');
      // Optional CMS subscriptions must not hold up the separate session
      // invalidation handshake if the subscriber has yet to acknowledge them.
      void initContentVarsSync().catch((error: unknown) => {
        console.error('Content vars sync unavailable:', error);
      });
      await preloadContentVars();
      console.log('Content vars preloaded, sync requested');
    } catch (error) {
      console.error('Failed to initialize content vars sync:', error);
      console.log('Running without cross-instance content vars invalidation');
    }

    // Subscribe to Redis pub/sub for CMS link cache invalidation.
    try {
      const { initCmsLinkSync } =
        await import('@/core/lib/content/cms-link-sync');
      void initCmsLinkSync().catch((error: unknown) => {
        console.error('CMS link sync unavailable:', error);
      });
      console.log('CMS link sync requested');
    } catch (error) {
      console.error('Failed to initialize CMS link sync:', error);
      console.log('Running without cross-instance link cache invalidation');
    }

    // Subscribe to session invalidations (bans, account erasure) broadcast by
    // other instances. Must live here for the same reason as the caches above:
    // tRPC's createContext reads the Next.js bundle's copy of the module.
    try {
      const { initSessionInvalidationSync } =
        await import('@/core/lib/auth/session-invalidation');
      await initSessionInvalidationSync();
      console.log('Session invalidation sync initialized');
    } catch (error) {
      console.error('Failed to initialize session invalidation sync:', error);
      console.log(
        'Bans apply to other instances only after the cookie cache expires'
      );
    }
  }
}
