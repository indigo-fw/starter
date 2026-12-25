'use client';
import { Coins } from 'lucide-react';

import { Link, type LinkProps } from '@/components/Link';
import { useWalletBalance } from '@/core/hooks/useWalletBalance';
import { useBlankTranslations } from '@/lib/translations';

export { useWalletBalance };
export function WalletBalance({ href }: { href: LinkProps['href'] }) {
  const __ = useBlankTranslations();
  const result = useWalletBalance();
  if (result.isError)
    return (
      <Link href={href} className="text-sm">
        {__('Check balance')}
      </Link>
    );
  if (!result.data) return null;
  return (
    <Link
      href={href}
      className="flex items-center gap-1.5 rounded-md bg-(--surface-secondary) px-2 py-1 text-sm font-medium hover:bg-(--surface-elevated)"
    >
      <Coins aria-hidden="true" className="size-4 text-amber-500" />
      <span className="sr-only">{__('Token balance')}</span>
      <span aria-live="polite" className="tabular-nums">
        {result.data.balance.toLocaleString()}
      </span>
    </Link>
  );
}
