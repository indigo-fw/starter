/** RFC 9728 puts the path of the resource behind the well-known name. Clients try this address first. */
import {
  metadataRoute,
  protectedResourceMetadata,
} from '@/core/lib/mcp/oauth-metadata';

export const dynamic = 'force-dynamic';
export const { GET, OPTIONS } = metadataRoute(protectedResourceMetadata);
