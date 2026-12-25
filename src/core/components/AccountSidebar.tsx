'use client';
import { type ElementType, useId, useRef, useState } from 'react';

import { useHydrated } from '../hooks/useHydrated';
import './account.css';
import { ChevronDown } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { useTranslations } from '@/lib/translations';
import { cn } from '@/lib/utils';

interface NavItem {
  href: string;
  label: string;
  icon: ElementType;
  exact?: boolean;
}
interface AccountSidebarProps {
  navItems: NavItem[];
}

export function AccountSidebar({ navItems }: AccountSidebarProps) {
  const pathname = usePathname();
  const current = navItems
    .filter(
      ({ href, exact }) =>
        pathname === href || (!exact && pathname.startsWith(href + '/'))
    )
    .sort((a, b) => b.href.length - a.href.length)[0];
  return <AccountMenu key={pathname} navItems={navItems} current={current} />;
}

function AccountMenu({
  navItems,
  current,
}: AccountSidebarProps & { current?: NavItem }) {
  const __ = useTranslations();
  const [open, setOpen] = useState(false);
  const hydrated = useHydrated();
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const label = __('My Account');
  const CurrentIcon = current?.icon;
  return (
    <nav
      className="account-sidebar w-full min-w-0 shrink-0 md:w-56"
      aria-label={label}
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          !open ||
          !trigger.current?.getClientRects().length
        )
          return;
        event.preventDefault();
        setOpen(false);
        trigger.current.focus();
      }}
    >
      <button
        disabled={!hydrated}
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-controls={listId}
        className="hidden min-h-12 w-full items-center gap-3 rounded-xl border border-(--border-primary) bg-(--surface-secondary) px-4 py-2 text-start font-semibold focus-visible:outline-2 md:hidden [@media(scripting:enabled)_and_(width<48rem)]:flex"
        onClick={() => setOpen(!open)}
      >
        {CurrentIcon && (
          <CurrentIcon
            aria-hidden
            size={19}
            className="shrink-0 text-brand-500"
          />
        )}
        <span className="min-w-0 flex-1 wrap-anywhere">
          {current?.label ?? label}
        </span>
        <ChevronDown
          size={18}
          aria-hidden
          className={cn(
            'shrink-0 motion-safe:transition-transform',
            open && 'rotate-180'
          )}
        />
      </button>
      <ul
        id={listId}
        className={cn(
          'mt-2 space-y-1 rounded-xl border border-(--border-primary) bg-(--surface-secondary) p-2 md:mt-0 md:block md:border-0 md:bg-transparent md:p-0',
          !open && '[@media(scripting:enabled)_and_(width<48rem)]:hidden'
        )}
      >
        {navItems.map(({ href, label: caption, icon: Icon }) => {
          const active = current?.href === href;
          return (
            <li key={href}>
              <Link
                href={href}
                prefetch={false}
                aria-current={active ? 'page' : undefined}
                onClick={() => setOpen(false)}
                className={cn(
                  'account-sidebar-link flex min-h-11 items-center gap-3 rounded-lg px-3 py-2 text-sm wrap-anywhere focus-visible:outline-2 motion-safe:transition-colors',
                  active
                    ? 'bg-brand-500/10 font-semibold text-brand-700 dark:text-brand-300'
                    : 'text-(--text-secondary) hover:bg-(--surface-primary) hover:text-(--text-primary)'
                )}
              >
                <Icon aria-hidden size={18} className="shrink-0" />
                <span className="min-w-0">{caption}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
