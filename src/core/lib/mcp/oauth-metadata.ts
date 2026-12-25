import { withSiteScope } from '@/core/lib/site/route-scope';
import { getServerAppUrl } from '@/lib/app-url-runtime';

/**
 * Discovery documents of the MCP sign-in (RFC 8414 and RFC 9728).
 *
 * Built here and not by the Better Auth plugin: with several sites the plugin has no fixed base
 * URL and answers `null`, and it names key and profile endpoints that do not exist.
 */

const SCOPES = ['openid', 'profile', 'email', 'offline_access'];

function publicOrigin(): string {
  // Behind a proxy the request URL holds an internal address no client can open.
  return new URL(getServerAppUrl()).origin;
}

export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/api/mcp`,
    authorization_servers: [origin],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
  };
}

export function authorizationServerMetadata(origin: string) {
  const base = `${origin}/api/auth/mcp`;
  return {
    issuer: origin,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    scopes_supported: SCOPES,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: [
      'none',
      'client_secret_basic',
      'client_secret_post',
    ],
    code_challenge_methods_supported: ['S256'],
  };
}

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, MCP-Protocol-Version',
  'Access-Control-Max-Age': '86400',
};

export function metadataRoute(build: (origin: string) => object) {
  return {
    GET: (request: Request) =>
      withSiteScope(request, async () =>
        Response.json(build(publicOrigin()), { headers: HEADERS })
      ),
    OPTIONS: () => new Response(null, { status: 204, headers: HEADERS }),
  };
}
