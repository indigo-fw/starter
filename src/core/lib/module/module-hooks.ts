/**
 * Runtime hook registry for cross-module communication.
 *
 * Modules register handlers during serverInit (via deps files).
 * Consuming code (e.g. webhook routes) calls `runHook` to invoke
 * all registered handlers for an event — no direct cross-module imports needed.
 *
 * Usage:
 *   // In module deps file (runs at server startup):
 *   registerHook('payment.conversion', async (userId, refId, amount) => { ... });
 *
 *   // In webhook route:
 *   await runHook('payment.conversion', userId, subscriptionId, amountCents);
 *
 * Type safety:
 *   Core defines events it owns in HookMap. Modules extend via declaration merging:
 *
 *     declare module '@/core/lib/module/module-hooks' {
 *       interface HookMap {
 *         'my.event': [userId: string, data: MyData];
 *       }
 *     }
 */
import { TRPCError } from '@trpc/server';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import type { SQL } from 'drizzle-orm';

import type { AccountExportAssets } from '@/core/lib/analytics/account-export-archive';
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';
import type { DrizzleDBOrTx } from '@/server/db';

// ─── Hook type map (extend via declaration merging) ────────────────────────

/**
 * Maps hook event names to their argument tuples.
 * Core defines events it owns. Modules extend via declaration merging.
 */
export interface HookMap {
  /** Optional staff list enrichment, only after pagination. Omit the field unless the module authorizes this request. */
  'user.list.activity': [
    viewer: {
      headers: Headers;
      session: {
        user: { id: string; role?: string | null };
        session: { id: string };
      };
    },
    ids: readonly string[],
    activity: { lastMessageAt?: ReadonlyMap<string, Date> },
  ];
  /** Staff search only. Adds accounts that a term identifies in another way, such as a number from an imported system. */
  'user.list.search': [term: string, ids: Set<string>];
  /** Staff list only. Adds conditions for the filters a project offers beside role and state. */
  'user.list.filter': [filters: Record<string, string>, conditions: SQL[]];
  /** Staff list only. Membership and balance of the accounts shown. */
  'user.list.facts': [
    ids: string[],
    facts: Map<string, { plan: string | null; tokens: number }>,
  ];
  /** Staff search only. Adds characters known under another identifier, such as an old number. */
  'character.list.search': [term: string, ids: Set<string>];
  /** Staff list only. Names the other identifier of the characters shown. */
  'character.list.labels': [ids: string[], labels: Map<string, string>];
  /** After staff blocked an account and its sessions ended. Money and content rules live with their owners. */
  'user.banned': [entry: { userId: string; actorId: string; reason: string }];
  /** After staff removed the block of an account. */
  'user.unbanned': [entry: { userId: string; actorId: string }];
  /** Optional activity-feed contribution. Emitters never import the activity module. */
  'activity.record': [
    entry: {
      actorId?: string;
      actorType?: 'user' | 'system';
      action: string;
      targetType?: string;
      targetId?: string;
      targetLabel?: string;
      metadata?: Record<string, unknown>;
      organizationId?: string;
      isPublic?: boolean;
    },
  ];
  'user.beforeDelete': [userId: string];
  /**
   * Erase or pseudonymize this user's personal data inside a module (GDPR
   * Art. 17). Core scrubs only `user`/`session`/`account`; anything a module
   * stores about a person — ticket bodies, comment authorship, chat messages,
   * shipping addresses — is invisible to core and must be handled here.
   *
   * Run as a GUARD, not a fire-and-forget hook: a scrubber that throws aborts
   * the erasure before the user row is destroyed, so the request can be
   * retried. Swallowing the error would report success while leaving the
   * personal data in place — the one outcome erasure must never produce.
   */
  /** Runs after the committed fence/session revocation, before any module removes ownership parents. */
  'user.anonymize.prepare': [userId: string];
  'user.anonymize': [userId: string];
  /**
   * Contribute this module's data about the user to a portability export
   * (GDPR Art. 20). Handlers WRITE into `bundle` under their own key —
   * `bundle.support = [...]` — because hooks return void; the caller reads
   * the mutated object afterwards.
   *
   * Also a guard: a silently-failing exporter yields an export that looks
   * complete but isn't.
   */
  'user.export': [userId: string, bundle: Record<string, unknown>];
  /** Await each authorized private asset. A missing/changed asset aborts the archive, never silently omits bytes. */
  'user.export.assets': [userId: string, assets: AccountExportAssets];
  /**
   * The address of an account changed, by its owner or by staff. Runs after the commit.
   * Services that hold the former address must move or erase it.
   */
  'user.emailChanged': [userId: string, previousEmail: string];
  /**
   * Fired right after a user + their personal org are created (from Better
   * Auth's `databaseHooks.user.create.after`). Optional modules hook in here
   * for per-signup setup — link orphaned guest records, seed module data,
   * grant a reverse trial — instead of the auth file hard-importing each
   * module's schema. `orgId` is the personal org just created (null if that
   * step failed).
   */
  'user.created': [
    user: { id: string; email: string; name: string | null },
    orgId: string | null,
  ];
  /**
   * The four events below are core-owned because their *emitters* live in
   * always-present code (auth router, ws server, organizations router,
   * subscriptions webhook). The consuming modules are optional — with no
   * handler registered, runHook/runGuard is a no-op. Declaring them in the
   * consumer module would break typecheck the moment that module is removed.
   */
  /** First-touch marketing attribution captured after auth (consumed by core-affiliates). */
  'attribution.capture': [
    userId: string,
    data: {
      refCode?: string;
      utmSource?: string;
      utmMedium?: string;
      utmCampaign?: string;
      extra?: Record<string, string>;
    },
    browser?: { sessionId: string; activeOrganizationId: string | null },
  ];
  /** A payment converted (consumed by core-affiliates for commissions). */
  'payment.conversion': [
    userId: string,
    referenceId: string,
    amountCents: number,
  ];
  /**
   * A converted payment was refunded (consumed by core-affiliates to claw the
   * commission back). `referenceId` must match the one passed to
   * `payment.conversion` for the same purchase; `amountCents` is the refunded
   * amount, so a partial refund claws back proportionally.
   */
  'payment.refund': [userId: string, referenceId: string, amountCents: number];
  /** Unhandled WS message types delegated to modules (e.g. core-chat voice calls). */
  'ws.message': [
    userId: string,
    msg: { type?: string; payload?: Record<string, unknown> },
    connectionId?: string,
    activeOrganizationId?: string,
  ];
  /** An authenticated transport closed; modules clean up only its owned work. */
  'ws.closed': [userId: string, connectionId: string];
  /** Feature gate guard (consumed by core-subscriptions; passes when absent). */
  'feature.require': [orgId: string, feature: string, currentUsage?: number];
  /** Native guest conversion only. Borrow the caller transaction, no external effects or new signup rewards. */
  'user.guestConverted': [
    tx: DrizzleDBOrTx,
    scope: Readonly<{
      userId: string;
      organizationId: string;
      registrationId: string;
    }>,
  ];
  /** Fired after an organization is created (consumed by core-payments to seed a billing profile). */
  'org.created': [
    orgId: string,
    name: string,
    /** Set only by the trusted personal workspace creation path. */
    personal?: Readonly<{ personalOwnerId: string }>,
  ];
}

// ─── Typed hook registry ───────────────────────────────────────────────────

type HookHandler = (...args: unknown[]) => Promise<void> | void;
const hooks = new Map<string, HookHandler[]>();
const runtime = globalThis as typeof globalThis & {
  __indigoNamedHooks?: Map<string, Map<string, HookHandler>>;
};
const namedHooks = (runtime.__indigoNamedHooks ??= new Map());
function namedHookCount() {
  let total = 0;
  for (const registrations of namedHooks.values()) total += registrations.size;
  return total;
}
registerMemoryStat('module.namedHooks', namedHookCount);

function handlers(event: string): HookHandler[] {
  return [
    ...(hooks.get(event) ?? []),
    ...(namedHooks.get(event)?.values() ?? []),
  ];
}

/** Browser receipts must distinguish an absent handler from a completed write. */
export function hasHook(event: keyof HookMap): boolean {
  return handlers(event).length > 0;
}

/** Stable names share registration across server/Next bundles and replace safely on reload. */
export function registerHook<K extends keyof HookMap>(
  event: K,
  handler: (...args: HookMap[K]) => Promise<void> | void,
  options?: { id: string }
): () => void {
  const wrapped: HookHandler = (...args) => handler(...(args as HookMap[K]));
  if (options) {
    if (!/^[a-z][a-z0-9:._-]{0,127}$/.test(options.id))
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Invalid module hook registration ID',
      });
    const registrations =
      namedHooks.get(event) ?? new Map<string, HookHandler>();
    if (!registrations.has(options.id) && namedHookCount() >= 256)
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Named module hook registration limit reached',
      });
    registrations.set(options.id, wrapped);
    namedHooks.set(event, registrations);
    return () => {
      if (registrations.get(options.id) !== wrapped) return;
      registrations.delete(options.id);
      if (!registrations.size && namedHooks.get(event) === registrations)
        namedHooks.delete(event);
    };
  }
  const list = hooks.get(event) ?? [];
  list.push(wrapped);
  hooks.set(event, list);
  return () => {
    const index = list.indexOf(wrapped);
    if (index >= 0) list.splice(index, 1);
    if (!list.length && hooks.get(event) === list) hooks.delete(event);
  };
}

/**
 * Run all handlers registered for a hook event.
 * Failures in individual handlers are caught (synchronous throws + async
 * rejections both) — they don't propagate to the caller or prevent other
 * handlers from running.
 *
 * The `Promise.resolve().then(...)` wrapper is load-bearing: a bare
 * `list.map((fn) => fn(...args))` would let a synchronously-throwing
 * handler abort the `.map()` itself, before `Promise.allSettled` ever
 * sees the rest of the list.
 */
export async function runHook<K extends keyof HookMap>(
  event: K,
  ...args: HookMap[K]
): Promise<void> {
  const list = handlers(event);
  if (list.length === 0) return;
  await Promise.allSettled(
    list.map((fn) => Promise.resolve().then(() => fn(...args)))
  );
}

/**
 * Remove registered handlers. Primary use is in tests, where the registry
 * is process-global and would otherwise accumulate handlers across cases.
 * Pass an event to clear just that event; omit to clear all hooks.
 *
 * Note: this does NOT touch channel authorizers, health checkers, or auth
 * middlewares — only `runHook`/`runGuard` handlers, which is the table that
 * accumulates per-test (one hook-event per `describe` block is typical).
 */
export function clearHooks<K extends keyof HookMap>(event?: K): void {
  if (event !== undefined) {
    hooks.delete(event);
    namedHooks.delete(event);
  } else {
    hooks.clear();
    namedHooks.clear();
  }
}

/**
 * Run handlers as guards — errors propagate to the caller.
 * Use for checks that should block the operation if they fail
 * (e.g., feature gates, authorization). No-ops if no handler registered.
 */
export async function runGuard<K extends keyof HookMap>(
  event: K,
  ...args: HookMap[K]
): Promise<void> {
  const list = handlers(event);
  for (const fn of list) {
    try {
      await fn(...args);
    } catch (error) {
      // Named handlers can throw another server bundle's TRPCError constructor.
      if (
        !(error instanceof TRPCError) &&
        error instanceof Error &&
        error.name === 'TRPCError' &&
        'code' in error &&
        typeof error.code === 'string' &&
        Object.hasOwn(TRPC_ERROR_CODES_BY_KEY, error.code)
      ) {
        throw new TRPCError({
          code: error.code as keyof typeof TRPC_ERROR_CODES_BY_KEY,
          message: error.message,
          cause: error,
        });
      }
      throw error;
    }
  }
}

// ─── Channel authorizers (for WebSocket) ────────────────────────────────────

/**
 * Channel authorizer function.
 * Returns true (authorized), false (denied), or null (not my channel — skip).
 */
export type DeliveryDecision = 'allow' | 'deny' | 'close';
export type ChannelDeliveryGuard = (
  userId: string | undefined,
  channel: string,
  messages: readonly string[],
  activeOrganizationId?: string
) => Promise<readonly DeliveryDecision[]>;
type ChannelAuthorizer = ((
  userId: string | undefined,
  channel: string,
  activeOrganizationId?: string
) => Promise<boolean | null>) & { delivery?: ChannelDeliveryGuard };

const channelAuthorizers: ChannelAuthorizer[] = [];

/**
 * Register a WebSocket channel authorizer.
 * Called during serverInit by modules that own channel prefixes.
 */
export function registerChannelAuthorizer(fn: ChannelAuthorizer): void {
  channelAuthorizers.push(fn);
}

/**
 * Check if a user can subscribe to a channel.
 * Iterates registered authorizers until one claims the channel.
 * Returns false if no authorizer recognizes the channel.
 */
export async function authorizeChannel(
  userId: string | undefined,
  channel: string,
  onGuard?: (guard: ChannelDeliveryGuard) => void,
  activeOrganizationId?: string
): Promise<boolean> {
  for (const fn of channelAuthorizers) {
    const result = await fn(userId, channel, activeOrganizationId);
    if (result && fn.delivery) onGuard?.(fn.delivery);
    if (result !== null) return result;
  }
  return false;
}

// ─── Health checks (for /api/health) ────────────────────────────────────────

interface HealthCheckResult {
  status: 'ok' | 'error' | 'degraded';
  details?: Record<string, unknown>;
}

type HealthChecker = () => Promise<HealthCheckResult>;

const healthCheckers = new Map<string, HealthChecker>();

/**
 * Register a module health check.
 * Called during serverInit. The health endpoint runs all registered checks.
 */
export function registerHealthCheck(
  moduleName: string,
  checker: HealthChecker
): void {
  healthCheckers.set(moduleName, checker);
}

/**
 * Run all registered module health checks.
 * Returns a map of module name → check result.
 */
export async function runHealthChecks(): Promise<
  Record<string, HealthCheckResult>
> {
  const results: Record<string, HealthCheckResult> = {};
  const entries = [...healthCheckers.entries()];

  const settled = await Promise.allSettled(
    entries.map(async ([name, checker]) => {
      const result = await checker();
      return { name, result };
    })
  );

  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      results[outcome.value.name] = outcome.value.result;
    } else {
      const name = entries[settled.indexOf(outcome)]?.[0] ?? 'unknown';
      results[name] = {
        status: 'error',
        details: { error: String(outcome.reason) },
      };
    }
  }

  return results;
}

/**
 * Get list of registered module names (for health overview).
 */
export function getRegisteredModules(): string[] {
  return [...healthCheckers.keys()];
}

// ─── Auth middleware (for tRPC) ─────────────────────────────────────────────

type AuthMiddlewareCtx = {
  session: {
    user: { id: string; role?: string; email?: string; banned?: boolean };
  };
};
type AuthMiddlewareFn = (ctx: AuthMiddlewareCtx) => Promise<void>;

const authMiddlewares: { name: string; fn: AuthMiddlewareFn }[] = [];

/**
 * Register an auth middleware hook.
 * Called during serverInit by modules that need custom auth checks (2FA, IP whitelist, etc.).
 * Throw a TRPCError to block access.
 */
export function registerAuthMiddleware(
  name: string,
  fn: AuthMiddlewareFn
): void {
  authMiddlewares.push({ name, fn });
}

/**
 * Run all registered auth middleware hooks sequentially.
 * Called by tRPC authMiddleware after core checks pass.
 * Any handler can throw TRPCError to block the request.
 */
export async function runAuthMiddleware(ctx: AuthMiddlewareCtx): Promise<void> {
  for (const { fn } of authMiddlewares) {
    await fn(ctx);
  }
}
