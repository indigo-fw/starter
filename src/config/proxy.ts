import type { ProjectProxy } from '@/core/lib/site/project-proxy';

/**
 * Project rules for the request pipeline: extra CSP hosts, own page policies, public files,
 * hidden template pages and handlers of old addresses. See the type for what each one does.
 */
export const projectProxy: ProjectProxy = {};
