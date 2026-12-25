/**
 * Named checks for uptime monitors, `/api/health?action=<name>`: 503 when that service is
 * down. The answer without an action stays green then, because the application still works.
 * Modules register their own actions during serverInit.
 */
export type HealthAction = (params: URLSearchParams) => Promise<Response>;

const runtime = globalThis as typeof globalThis & {
  __indigoHealthActions?: Map<string, HealthAction>;
};
// The server start and the route live in different bundles of one process.
const actions = (runtime.__indigoHealthActions ??= new Map());

/** The latest registration of a name wins, so a reload replaces it. */
export function registerHealthAction(name: string, action: HealthAction) {
  actions.set(name, action);
}

export function getHealthAction(name: string): HealthAction | undefined {
  return actions.get(name);
}

/** The address is public: an answer must not hold secrets, host names or names of providers. */
export const healthAnswer = (
  body: { status: string; [key: string]: unknown },
  code?: number
) =>
  Response.json(body, {
    status: code ?? (body.status === 'ok' ? 200 : 503),
    headers: { 'Cache-Control': 'no-store' },
  });

/** `n` newest requests decide. Only a valid number replaces the default. */
export function healthWindow(params: URLSearchParams) {
  const raw = params.get('n')?.trim();
  const parsed = raw ? Number(raw) : NaN;
  return Number.isInteger(parsed) ? Math.min(10, Math.max(1, parsed)) : 3;
}

export const PROBE_MS = 60_000;
const MAX_PROBES = 500;

/**
 * An answer is shared for a while, so a public address cannot be used to flood a provider.
 * Give checks whose key the caller chooses their own pool: they must never push out the
 * few fixed ones.
 */
export function createProbePool() {
  const probes = new Map<string, { until: number; result: Promise<unknown> }>();
  return async function shared<T>(
    key: string,
    run: () => Promise<T>,
    keep: (value: T) => number = () => PROBE_MS
  ): Promise<T> {
    const now = Date.now();
    const known = probes.get(key);
    if (known && known.until > now) return known.result as Promise<T>;
    if (probes.size >= MAX_PROBES)
      for (const [old, { until }] of probes)
        if (until <= now || probes.size >= MAX_PROBES) probes.delete(old);
    const result = run();
    const entry = { until: now + PROBE_MS, result };
    probes.set(key, entry);
    try {
      const value = await result;
      const time = keep(value);
      if (time) entry.until = Date.now() + time;
      else if (probes.get(key) === entry) probes.delete(key);
      return value;
    } catch (error) {
      probes.delete(key);
      throw error;
    }
  };
}
