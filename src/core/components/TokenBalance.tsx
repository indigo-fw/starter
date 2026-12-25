'use client';

import { useEffect, useState } from 'react';

import { Coins } from 'lucide-react';
import Link from 'next/link';

import { useWalletBalance } from '@/core/hooks/useWalletBalance';
import { useAdminTranslations } from '@/lib/translations';
import { cn } from '@/lib/utils';

interface TokenBalanceProps {
  href?: string;
}
export function TokenBalance({ href }: TokenBalanceProps) {
  const { data } = useWalletBalance();
  if (!data) return null;
  return <CurrentBalance key={data.orgId} balance={data.balance} href={href} />;
}
function CurrentBalance({
  href,
  balance,
}: TokenBalanceProps & { balance: number }) {
  const __ = useAdminTranslations();
  const [animating, setAnimating] = useState(false);
  const [prevBalance, setPrevBalance] = useState<number | null>(null);
  // Trigger animation when balance changes (adjust state during render — React docs pattern)
  if (prevBalance !== null && balance !== prevBalance && !animating) {
    setAnimating(true);
  }
  if (prevBalance !== balance) {
    setPrevBalance(balance);
  }

  // Clear animation after duration
  useEffect(() => {
    if (!animating) return;
    const timer = setTimeout(() => setAnimating(false), 600);
    return () => clearTimeout(timer);
  }, [animating]);

  const content = (
    <div
      className={cn(
        'flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium',
        'bg-(--surface-secondary) hover:bg-(--surface-elevated)',
        'cursor-pointer motion-safe:transition-transform motion-safe:duration-300',
        animating && 'motion-safe:scale-110'
      )}
      title={__('Token balance')}
    >
      <Coins className="h-4 w-4 text-amber-500" />
      <span aria-live="polite" className="tabular-nums">
        {balance.toLocaleString()}
      </span>
    </div>
  );

  if (href) {
    return <Link href={href}>{content}</Link>;
  }
  return content;
}
