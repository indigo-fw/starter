/**
 * OAuth 2.0 Authorization Server Metadata (RFC 8414).
 *
 * MCP clients (Claude Code, claude.ai custom connectors, Cursor) discover the
 * authorize/token/registration endpoints here and drive the browser-popup
 * login flow. The endpoints belong to Better Auth's `mcp` plugin.
 */
import {
  authorizationServerMetadata,
  metadataRoute,
} from '@/core/lib/mcp/oauth-metadata';

export const dynamic = 'force-dynamic';
export const { GET, OPTIONS } = metadataRoute(authorizationServerMetadata);
