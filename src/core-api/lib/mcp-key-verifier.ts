/**
 * core-api's MCP key verifier — side-effect module registered via
 * `mcpInit` in module.config.ts (aggregated into generated/module-mcp.ts).
 *
 * Bridges core's MCP auth to this module's `saas_api_keys` table: verifies
 * the bearer token, resolves the key's creator (the user the agent acts as),
 * and bumps lastUsedAt. Also registers the `mcp:invoke` scope so it shows up
 * in the key-management UI's scope picker.
 */
import { touchKeyLastUsed, verifyApiKey } from '@/core-api/lib/api-key-service';
import { registerApiScopes } from '@/core-api/lib/api-scopes';
import { MCP_SCOPE, registerMcpKeyVerifier } from '@/core/lib/mcp/key-verifier';

registerApiScopes([
  {
    id: MCP_SCOPE,
    label: 'Invoke MCP tools (agent access)',
    module: 'core-api',
  },
]);

registerMcpKeyVerifier(async (token) => {
  const verified = await verifyApiKey(token);
  if (!verified) return null;

  // Bind the principal to the same snapshot used for membership checks.
  touchKeyLastUsed(verified.id);

  return {
    apiKeyId: verified.id,
    organizationId: verified.organizationId,
    userId: verified.createdBy,
    scopes: verified.scopes,
    approved: verified.approved,
    readOnly: verified.readOnly,
  };
});
