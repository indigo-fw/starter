'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';

import {
  CreditCard,
  LogIn,
  LogOut,
  RefreshCw,
  Settings,
  Shield,
  User,
  UserPlus,
} from 'lucide-react';
import Image from 'next/image';

import { Link, type LinkProps } from '@/components/Link';
import { accountRoutes } from '@/config/routes';
import { useCloseOnClickOutside } from '@/core/hooks/useCloseOnClickOutside';
import { useHydrated } from '@/core/hooks/useHydrated';
import { leaveBrowserAlerts } from '@/core/lib/notifications/leave-browser-alerts';
import { displayEmail } from '@/core/lib/auth/display-email';
import { signOut, useSession } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';
import { cn } from '@/lib/utils';
import { useAuthDialogStore } from '@/store/auth-dialog-store';

const itemClass =
  'user-menu-item flex items-center gap-2 px-3 py-2 text-sm transition-colors hover:bg-(--surface-secondary)';

export interface UserMenuEntry {
  href: LinkProps['href'];
  label: ReactNode;
  icon?: ReactNode;
}

export function UserMenu({
  links,
  entries,
  trigger,
}: {
  /** Added below the standard entries. */
  links?: readonly UserMenuEntry[];
  /** Replaces the account summary and the standard entries. */
  entries?: readonly UserMenuEntry[];
  /** Content of the button instead of the avatar. */
  trigger?: ReactNode;
} = {}) {
  const hydrated = useHydrated();
  const {
    data: session,
    isPending,
    error,
    refetch,
    isRefetching,
  } = useSession();
  const throttled = error?.status === 429;
  const [retried, setRetried] = useState(false);
  useEffect(() => {
    // The proxy returns Retry-After: 60. Limit automatic recovery to one request per mount.
    if (!throttled || retried || isPending || isRefetching) return;
    const timer = window.setTimeout(() => {
      setRetried(true);
      void refetch();
    }, 60000);
    return () => window.clearTimeout(timer);
  }, [throttled, retried, isPending, isRefetching, refetch]);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const openLoginDialog = useAuthDialogStore((s) => s.openLoginDialog);
  const openRegisterDialog = useAuthDialogStore((s) => s.openRegisterDialog);
  const __ = useBlankTranslations();

  useCloseOnClickOutside(ref, () => setOpen(false), { enabled: open });

  if (!hydrated || isPending || isRefetching) return null;

  if (error) {
    if (throttled && !retried) {
      const message = __(
        'Too many requests. Wait a minute before trying again.'
      );
      return (
        <span
          role="status"
          title={message}
          className="inline-flex p-2 text-(--text-secondary)"
        >
          <RefreshCw
            size={17}
            aria-hidden="true"
            className="motion-safe:animate-pulse"
          />
          <span className="sr-only">{message}</span>
        </span>
      );
    }
    return (
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => void refetch()}
      >
        <RefreshCw size={16} aria-hidden="true" />
        {__('Retry')}
      </button>
    );
  }

  if (!session?.user) {
    return (
      <div className="flex items-center gap-0.5 sm:gap-2">
        <button
          type="button"
          onClick={openLoginDialog}
          title={__('Sign In')}
          className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-lg text-sm font-medium text-(--text-primary) transition-colors hover:text-brand-500"
        >
          <LogIn size={17} aria-hidden="true" className="sm:hidden" />
          <span className="sr-only sm:not-sr-only">{__('Sign In')}</span>
        </button>
        {process.env.NEXT_PUBLIC_REGISTRATION_ENABLED !== 'false' && (
          <button
            type="button"
            onClick={openRegisterDialog}
            title={__('Sign Up')}
            className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-lg bg-brand-500 text-sm font-medium text-white transition-colors hover:bg-brand-600 sm:px-3 sm:py-1.5"
          >
            <UserPlus size={17} aria-hidden="true" className="sm:hidden" />
            <span className="sr-only sm:not-sr-only">{__('Sign Up')}</span>
          </button>
        )}
      </div>
    );
  }

  const handleSignOut = async () => {
    await leaveBrowserAlerts();
    await signOut();
    window.location.href = '/';
  };

  const items: readonly UserMenuEntry[] = entries ?? [
    {
      href: accountRoutes.home,
      label: __('Account'),
      icon: <User size={16} />,
    },
    {
      href: accountRoutes.settings,
      label: __('Settings'),
      icon: <Settings size={16} />,
    },
    {
      href: accountRoutes.security,
      label: __('Security'),
      icon: <Shield size={16} />,
    },
    {
      href: accountRoutes.billing,
      label: __('Billing'),
      icon: <CreditCard size={16} />,
    },
    ...(links ?? []),
  ];
  const email = displayEmail(session.user);
  const userImage = (session.user as { image?: string | null }).image;

  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.stopPropagation();
          setOpen(false);
          ref.current?.querySelector('button')?.focus();
        }
      }}
    >
      <button
        type="button"
        aria-label={__('Account')}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn(
          'flex items-center gap-2 rounded-lg p-1.5 transition-colors hover:bg-(--surface-secondary)'
        )}
      >
        {trigger ? (
          trigger
        ) : userImage ? (
          <Image
            src={userImage}
            alt=""
            width={32}
            height={32}
            className="h-8 w-8 rounded-full object-cover"
            unoptimized
          />
        ) : (
          <div className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-500 text-sm font-medium text-white">
            {(session.user.name?.[0] ?? email?.[0] ?? '?').toUpperCase()}
          </div>
        )}
      </button>

      {open && (
        <div className="user-menu-panel absolute top-full right-0 z-50 mt-1 max-h-[calc(100dvh-5rem)] w-56 overflow-y-auto overscroll-contain rounded-lg border border-(--border-primary) bg-(--surface-primary) py-1 shadow-lg">
          {!entries && (
            <div className="border-b border-(--border-primary) px-3 py-2">
              <p className="truncate text-sm font-medium">
                {session.user.name}
              </p>
              {email && (
                <p className="truncate text-xs text-(--text-secondary)">
                  <bdi>{email}</bdi>
                </p>
              )}
            </div>
          )}

          {items.map(({ href, label, icon }, index) => (
            <Link
              key={index}
              href={href}
              onClick={() => setOpen(false)}
              className={itemClass}
            >
              {icon}
              {label}
            </Link>
          ))}
          <div className="mt-1 border-t border-(--border-primary) pt-1">
            <button
              onClick={handleSignOut}
              className={cn(itemClass, 'w-full text-left', !entries && 'text-danger-500')}
            >
              {!entries && <LogOut size={16} />}
              {entries ? __('Logout') : __('Sign Out')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
