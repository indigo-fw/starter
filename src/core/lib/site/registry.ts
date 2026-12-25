import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { destination } from '@/core/lib/auth/login-destination';
import { getScope } from '@/core/lib/infra/scope';

/**
 * Registered sites of one deployment: brands that share its customer
 * identity, wallet and database. A site is resolved from the request host on
 * the server only; client headers never choose it.
 *
 * Configuration is per deployment, read once from INDIGO_SITES (JSON array of
 * { id, name, origins }). The first origin is the site's primary origin.
 * Without INDIGO_SITES the deployment runs as a single site and nothing here
 * changes behaviour. An invalid value fails startup instead of silently
 * falling back to single-site mode.
 *
 * Separate businesses (partners) are separate deployments with their own
 * database and INDIGO_SITES; they never appear in each other's registry.
 */
export interface RegisteredSite {
  id: string;
  name: string;
  /** Primary origin, e.g. https://brand.example */
  origin: string;
  origins: string[];
  /** Normalized hosts (host[:port]) this site answers on. */
  hosts: string[];
}

const MAX_SITES = 32;
const siteSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  name: z.string().trim().min(1).max(80),
  origins: z.array(z.string().max(200)).min(1).max(10),
});

function invalid(message: string): TRPCError {
  return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message });
}

function parseOrigin(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid('Invalid site origin: ' + raw);
  }
  const httpsOnly = process.env.NODE_ENV === 'production';
  if (
    (url.protocol !== 'https:' && (httpsOnly || url.protocol !== 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    raw.replace(/\/$/, '') !== url.origin
  )
    throw invalid(
      'Site origins must be bare ' +
        (httpsOnly ? 'https' : 'http(s)') +
        ' origins: ' +
        raw
    );
  return url;
}

export function buildSites(value: unknown): RegisteredSite[] {
  const parsed = z.array(siteSchema).max(MAX_SITES).parse(value);
  const ids = new Set<string>();
  const hosts = new Map<string, string>();
  return parsed.map((entry) => {
    if (ids.has(entry.id)) throw invalid('Duplicate site id: ' + entry.id);
    ids.add(entry.id);
    const urls = entry.origins.map(parseOrigin);
    for (const url of urls) {
      const owner = hosts.get(url.host);
      if (owner) throw invalid('Host ' + url.host + ' is registered twice');
      hosts.set(url.host, entry.id);
    }
    return {
      id: entry.id,
      name: entry.name,
      origin: urls[0]!.origin,
      origins: urls.map((u) => u.origin),
      hosts: urls.map((u) => u.host),
    };
  });
}

// Process-global so the proxy, route and custom-server bundles agree.
const KEY = Symbol.for('indigo.sites');
const runtime = globalThis as typeof globalThis & {
  [KEY]?: { sites: RegisteredSite[]; byHost: Map<string, RegisteredSite> };
};

function load() {
  if (runtime[KEY]) return runtime[KEY];
  const raw = process.env.INDIGO_SITES?.trim();
  let value: unknown = [];
  if (raw) {
    try {
      value = JSON.parse(raw);
    } catch {
      throw invalid('INDIGO_SITES is not valid JSON');
    }
  }
  return install(buildSites(value));
}

function install(sites: RegisteredSite[]) {
  const byHost = new Map<string, RegisteredSite>();
  for (const site of sites)
    for (const host of site.hosts) byHost.set(host, site);
  runtime[KEY] = { sites, byHost };
  return runtime[KEY];
}

/** Test and tooling hook; null re-reads INDIGO_SITES on next use. */
export function setRegisteredSites(value: unknown | null): void {
  if (value === null) runtime[KEY] = undefined;
  else install(buildSites(value));
}

export function registeredSites(): RegisteredSite[] {
  return load().sites;
}

/** Whether this deployment declares sites; false means single-site mode. */
export function sitesEnabled(): boolean {
  return load().sites.length > 0;
}

export function siteById(id: string): RegisteredSite | undefined {
  return load().sites.find((site) => site.id === id);
}

/** host[:port] from a Host header, lowercased, default ports removed. */
export function normalizeHost(value: string | null | undefined): string | null {
  const host = value?.trim().toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 255 || /[\s/\\@]/.test(host)) return null;
  return host.replace(/:(80|443)$/, '');
}

export function siteForHost(
  value: string | null | undefined
): RegisteredSite | undefined {
  const host = normalizeHost(value);
  return host ? load().byHost.get(host) : undefined;
}

/** Site whose registered origin (scheme, host and port) equals `value`. */
export function siteForOrigin(
  value: string | null | undefined
): RegisteredSite | undefined {
  if (!value || value.length > 300) return undefined;
  let origin: string;
  try {
    origin = new URL(value).origin;
  } catch {
    return undefined;
  }
  return load().sites.find((site) => site.origins.includes(origin));
}

/** Every registered host, for Better Auth's per-request base URL. */
export function siteHosts(): string[] {
  return load().sites.flatMap((site) => site.hosts);
}

/**
 * Site of the current request scope (set by the proxy-resolved host on tRPC,
 * auth and WebSocket paths, and restored inside queued jobs). Undefined in
 * single-site mode or outside a scoped request.
 */
export function currentSite(): RegisteredSite | undefined {
  const scope = getScope();
  return scope ? siteById(scope) : undefined;
}

/** Origins Better Auth should trust for credentialed requests. */
export function trustedSiteOrigins(): string[] {
  return load().sites.flatMap((site) => site.origins);
}

/**
 * Relative in-app path safe to redirect to after a handoff. Absolute URLs,
 * protocol-relative paths and backslash tricks are refused.
 */
export function safeReturnPath(
  value: string | null | undefined
): string | null {
  if (!value) return '/';
  if (typeof value !== 'string' || value.length > 512) return null;
  const path = destination(value, '');
  return path && path.length <= 512 ? path : null;
}
