import type { ComponentProps } from 'react';

// The address already carries its language, so the locale-aware link would add it twice.
// eslint-disable-next-line no-restricted-imports
import NextLink from 'next/link';

import { DEFAULT_LOCALE } from '@/lib/constants';

/** For an address that already carries its language. An English page changes the whole document. */
export function ContentLink({
  href,
  ...props
}: ComponentProps<'a'> & { href: string }) {
  return href.startsWith('/' + DEFAULT_LOCALE + '/') ? (
    <a href={href} {...props} />
  ) : (
    <NextLink href={href} prefetch={false} {...props} />
  );
}
