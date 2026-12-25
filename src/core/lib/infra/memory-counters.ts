// Shared by server telemetry and offline commands. Registering a counter must
// not load heap bindings, a heartbeat or a logger.
type StatProvider = () => number;

// The custom server (server.ts) and the Next.js server bundle are separate
// module graphs (same reason src/instrumentation.ts exists). A module-level Map
// would exist once per graph, so the heartbeat (started from server.ts) would
// never see providers registered from Next-bundled code. Keep the registry on
// globalThis so all graphs share it.
const REGISTRY_KEY = Symbol.for('indigo.memoryStatProviders');

export function memoryCounters(): ReadonlyMap<string, StatProvider> {
  return getRegistry();
}

function getRegistry(): Map<string, StatProvider> {
  const g = globalThis as Record<symbol, unknown>;
  if (!g[REGISTRY_KEY]) {
    g[REGISTRY_KEY] = new Map<string, StatProvider>();
  }
  return g[REGISTRY_KEY] as Map<string, StatProvider>;
}

/**
 * Register a named counter (e.g. the size of an in-memory cache) to be
 * included in the periodic memory-stats log line and `/api/health`.
 * Registering the same name again overwrites — safe under dev HMR re-imports.
 */
export function registerMemoryStat(name: string, provider: StatProvider): void {
  getRegistry().set(name, provider);
}
