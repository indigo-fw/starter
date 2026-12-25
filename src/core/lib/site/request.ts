import {
  type RegisteredSite,
  siteForHost,
  siteForOrigin,
  sitesEnabled,
} from './registry';
import { TRPCError } from '@trpc/server';

export type SiteResolution =
  | { status: 'single' }
  | { status: 'resolved'; site: RegisteredSite }
  | { status: 'unknown' };

/** Header the proxy sets for downstream code; never read from the client. */
export const SITE_HEADER = 'x-indigo-site';

/**
 * Resolves the site from the request Host on the server. The edge must pass
 * the original Host through; X-Forwarded-Host is client-controllable and is
 * deliberately ignored.
 */
export function resolveRequestSite(
  host: string | null | undefined
): SiteResolution {
  if (!sitesEnabled()) return { status: 'single' };
  const site = siteForHost(host);
  return site ? { status: 'resolved', site } : { status: 'unknown' };
}

/**
 * WebSocket upgrades may arrive on a dedicated port, so the Host can differ
 * from the page's. Browsers always send the page Origin: a foreign Origin is
 * refused even on a registered Host (cross-site WebSocket hijacking with the
 * victim's cookies), and a registered Origin is accepted on the dedicated port.
 */
export function resolveSocketSite(
  host: string | null | undefined,
  origin: string | null | undefined
): SiteResolution | { status: 'foreign_origin' } {
  if (!sitesEnabled()) return { status: 'single' };
  if (origin) {
    const site = siteForOrigin(origin);
    return site ? { status: 'resolved', site } : { status: 'foreign_origin' };
  }
  return resolveRequestSite(host);
}

/** Site for a request, null in single-site mode; FORBIDDEN on an unregistered host. */
export function requireRequestSite(headers: Headers): RegisteredSite | null {
  const resolution = resolveRequestSite(headers.get('host'));
  if (resolution.status === 'unknown')
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Unknown site' });
  return resolution.status === 'resolved' ? resolution.site : null;
}

/**
 * Request headers to forward downstream: every client-supplied site header is
 * dropped (x-site-*, x-indigo-site), then the server-resolved site is set.
 */
export function forwardedSiteHeaders(
  incoming: Headers,
  resolution: SiteResolution
): Headers {
  const headers = new Headers(incoming);
  for (const name of [...headers.keys()])
    if (name.startsWith('x-site-') || name === SITE_HEADER)
      headers.delete(name);
  if (resolution.status === 'resolved') {
    headers.set(SITE_HEADER, resolution.site.id);
    // Downstream URL builders (Better Auth's per-request base URL) prefer the
    // forwarded host and protocol; pin both to the registered origin so a
    // client cannot steer email links or redirects with its own headers.
    const origin = new URL(resolution.site.origin);
    headers.set('x-forwarded-host', origin.host);
    headers.set('x-forwarded-proto', origin.protocol.slice(0, -1));
  }
  return headers;
}
