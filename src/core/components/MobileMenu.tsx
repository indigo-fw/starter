'use client';

import { useCallback, useId, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

import './MobileMenu.css';
import { Menu, X } from 'lucide-react';
import { usePathname } from 'next/navigation';

import { useOverlay } from '@/core/hooks/useOverlay';
import { useBlankTranslations } from '@/core/lib/i18n/translations';
import { cn } from '@/lib/utils';

interface NavItem {
  label: string;
  url: string;
}

interface Props {
  items: NavItem[];
  triggerClassName?: string;
}

// Stable no-op subscription for useSyncExternalStore hydration detection.
const emptySubscribe = () => () => {};

export function MobileMenu({ items, triggerClassName = 'sm:hidden' }: Props) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const __ = useBlankTranslations();
  const menuId = useId();
  const titleId = menuId + '-title';

  // Portal target requires `document` — only available after hydration.
  // useSyncExternalStore's server/client snapshot split is the render-safe
  // way to detect hydration (no setState-in-effect).
  const mounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );

  const close = useCallback(() => setOpen(false), []);
  const { panelRef, animateOpen } = useOverlay({
    open: mounted && open,
    onClose: close,
  });

  // Close on route change (adjust state during render — React docs pattern)
  const [prevPathname, setPrevPathname] = useState(pathname);
  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    if (open) setOpen(false);
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn('icon-btn', triggerClassName)}
        aria-label={__('Open menu')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={menuId}
      >
        <Menu className="h-5 w-5" aria-hidden="true" />
      </button>

      {/* Portal the overlay + drawer to <body> to escape the header's
          containing block. .app-header has `backdrop-filter: blur(...)`, and
          any ancestor with backdrop-filter / transform / filter / perspective
          re-roots position:fixed to that ancestor instead of the viewport —
          so top:0/bottom:0 would span the 56px header height, not 100vh,
          shrinking the drawer to a tiny scrolling strip. */}
      {mounted &&
        createPortal(
          <div
            id={menuId}
            data-overlay-root
            role="dialog"
            aria-labelledby={titleId}
            aria-modal={open || undefined}
            aria-hidden={!open || undefined}
            inert={!open || undefined}
            className="app-mobile-menu"
          >
            <div
              className={cn(
                'app-mobile-overlay transition-opacity duration-200 motion-reduce:transition-none',
                animateOpen ? 'opacity-100' : 'pointer-events-none opacity-0'
              )}
              onClick={close}
              aria-hidden
            />

            <div
              ref={panelRef}
              className={cn(
                'app-mobile-drawer transition-transform duration-200 motion-reduce:transition-none',
                animateOpen ? 'translate-x-0' : 'translate-x-full'
              )}
            >
              <div className="app-mobile-drawer-header">
                <span
                  id={titleId}
                  className="text-sm font-semibold text-(--text-primary)"
                >
                  {__('Menu')}
                </span>
                <button
                  type="button"
                  onClick={close}
                  className="icon-btn"
                  aria-label={__('Close menu')}
                >
                  <X className="h-5 w-5" aria-hidden="true" />
                </button>
              </div>

              <nav className="app-mobile-drawer-nav">
                {items.map((item) => (
                  <a
                    key={item.url}
                    href={item.url}
                    onClick={close}
                    aria-current={pathname === item.url ? 'page' : undefined}
                    className={cn(
                      'app-mobile-drawer-link',
                      pathname === item.url && 'app-mobile-drawer-link-active'
                    )}
                  >
                    {item.label}
                  </a>
                ))}
              </nav>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
