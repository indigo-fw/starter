'use client';
import { useEffect, useSyncExternalStore } from 'react';

import { usePathname } from 'next/navigation';

import { DEFAULT_LOCALE, LOCALES, type Locale } from '@/lib/constants';

type Sibling = { lang: string; slug: string };
type Entry = { path: string; prefix: string; siblings: readonly Sibling[] };

// The layout persists across Next navigations. Each mounted article owns its
// registration, and a previous route cannot supply a new page's destinations.
const listeners = new Set<() => void>();
let active: Entry | null = null;
function publish(entry: Entry | null) {
  active = entry;
  for (const notify of listeners) notify();
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
function basePath(path: string) {
  const first = path.split('/')[1] ?? '';
  return LOCALES.some((code) => code === first)
    ? path.slice(first.length + 1) || '/'
    : path;
}

/** Register only published translations supplied by the current server renderer. */
export function PageLanguages({
  prefix,
  slug,
  siblings,
}: {
  prefix: string;
  slug: string;
  siblings: readonly Sibling[];
}) {
  const pathname = usePathname();
  useEffect(() => {
    const path = basePath(pathname).replace(/\/$/, '');
    if (path !== prefix + slug && path !== prefix + encodeURIComponent(slug))
      return;
    const entry = { path: pathname, prefix, siblings };
    publish(entry);
    return () => {
      if (active === entry) publish(null);
    };
  }, [prefix, slug, siblings, pathname]);
  return null;
}

/** Explicit locale prefixes also let the proxy reset a previous non-default cookie. */
export function languageDestination(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>,
  locale: Locale,
  page: Entry | null
) {
  const { pathname, search, hash } = location;
  let target = basePath(pathname);
  if (page?.path === pathname && /^\/(?:[a-z0-9_-]+\/)*$/i.test(page.prefix)) {
    const sibling =
      page.siblings.find((item) => item.lang === locale) ??
      page.siblings.find((item) => item.lang === DEFAULT_LOCALE);
    if (!sibling && page.siblings.length && pathname.split('/')[1] !== locale)
      return '/' + locale;
    if (sibling && /^[\p{L}\p{M}\p{N}_-]+$/u.test(sibling.slug))
      target = page.prefix + encodeURIComponent(sibling.slug);
  }
  return '/' + locale + target + search + hash;
}

/** Read one immutable page snapshot. Static routes have no translation group. */
export function usePageLanguages() {
  const pathname = usePathname();
  const current = useSyncExternalStore(
    subscribe,
    () => active,
    () => null
  );
  return current?.path === pathname ? current : null;
}
