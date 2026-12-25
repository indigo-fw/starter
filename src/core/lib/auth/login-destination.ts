import { DEFAULT_LOCALE, LOCALES } from '@/lib/constants';

export function destination(
  value: string | null | undefined,
  fallback = '/account'
) {
  if (
    !value ||
    value.length > 2048 ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    /[\\\u0000-\u001f\u007f]/.test(value)
  )
    return fallback;
  try {
    const url = new URL(value, 'https://local.invalid');
    const path = decodeURIComponent(url.pathname);
    if (
      url.origin !== 'https://local.invalid' ||
      path.startsWith('//') ||
      /[\u0000-\u001f\u007f]/.test(path) ||
      path.includes('\\') ||
      /^(?:\/[a-z]{2})?\/(?:user\/security|api\/auth|(?:dashboard\/)?login)(?:\/|$)/i.test(
        path
      )
    )
      return fallback;
    return url.pathname + url.search + url.hash;
  } catch {
    return fallback;
  }
}

export function customerLoginDestination(
  value: string | null | undefined,
  locale: string | undefined
) {
  const path = destination(value);
  const prefix = LOCALES.find((l) => l === locale);
  const pathname = path.split(/[?#]/, 1)[0] ?? '';
  const localized = LOCALES.some(
    (l) => pathname === '/' + l || pathname.startsWith('/' + l + '/')
  );
  return prefix &&
    prefix !== DEFAULT_LOCALE &&
    !localized &&
    !/^\/dashboard(?:\/|$)/.test(pathname)
    ? '/' + prefix + path
    : path;
}
