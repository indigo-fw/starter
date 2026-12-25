import { buildCanonicalUrl } from './canonical';
import type { Metadata } from 'next';

import { DEFAULT_LOCALE } from '@/lib/constants';

/** A default-language fallback is not a translated, indexable representation. */
export function applyFallbackMetadata(
  metadata: Metadata,
  isFallback: boolean | undefined,
  path: string
): Metadata {
  if (!isFallback) return metadata;
  return {
    ...metadata,
    robots: { index: false, follow: true },
    alternates: { canonical: buildCanonicalUrl(path, DEFAULT_LOCALE) },
  };
}
