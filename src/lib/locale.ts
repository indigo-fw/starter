import { localePath } from '@/core/lib/i18n/locale';
import type { Locale } from '@/lib/constants';

export { localePath } from '@/core/lib/i18n/locale';

/** Next's default slash policy serves a localized homepage at /de, not /de/. */
export function canonicalLocalePath(path: string, locale: Locale): string {
  const localized = localePath(path, locale);
  return (path === '/' || path === '') && localized !== '/'
    ? localized.replace(/\/$/, '')
    : localized;
}
