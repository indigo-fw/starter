import type { ProjectMcpTools } from '@/core/lib/mcp/types';

/**
 * Agent tools of this project (`core/lib/mcp/discover.ts`). A hidden tool cannot be found or
 * called. A promoted one is in the first list an agent sees, all others need `search_tools`.
 * Both are empty: every tool is offered, and only procedures with an own description are listed.
 */
export const projectMcpTools: ProjectMcpTools = {
  hidden: () => false,
  promoted: {},
};
