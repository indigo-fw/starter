import { withScopeAsync } from '@/core/lib/infra/scope';
import { resolveRequestSite } from '@/core/lib/site/request';

/**
 * Runs a route handler inside the request's brand scope so caches, URL
 * builders and queued jobs belong to that brand. Unknown hosts get 421 like
 * the proxy gives them; single-site deployments run unscoped.
 */
export function withSiteScope(
  request: Request,
  handle: () => Promise<Response>
): Promise<Response> {
  const resolution = resolveRequestSite(request.headers.get('host'));
  if (resolution.status === 'unknown')
    return Promise.resolve(new Response('Unknown site', { status: 421 }));
  return withScopeAsync(
    resolution.status === 'resolved' ? resolution.site.id : null,
    handle
  );
}
