import { headers } from 'next/headers';

import { withScope } from '@/core/lib/infra/scope';
import {
  currentSite,
  siteForOrigin,
  sitesEnabled,
} from '@/core/lib/site/registry';
import { requireRequestSite } from '@/core/lib/site/request';

// Each Next metadata entry runs separately from parent layouts and route handlers.
// Keep static single-site metadata usable without a request context.
export async function withMetadataSite<T>(
  render: (origin?: string) => Promise<T>
): Promise<T> {
  if (!sitesEnabled()) return render();
  const site = requireRequestSite(await headers());
  return withScope(site?.id ?? null, () => render(site?.origin));
}

interface DeploymentBrand {
  name: string;
  url: string;
}

// Two registered sites may intentionally share a display name. Only the
// deployment's configured origin can supply the default assets and contacts.
export function scopedBrand(config: DeploymentBrand) {
  const site = currentSite();
  if (!site) {
    if (sitesEnabled()) throw new Error('Missing request site');
    return { name: config.name, primary: true };
  }
  return {
    name: site.name,
    primary:
      site.name === config.name && siteForOrigin(config.url)?.id === site.id,
  };
}

export function requestBrand(config: DeploymentBrand) {
  return withMetadataSite(async () => scopedBrand(config));
}
