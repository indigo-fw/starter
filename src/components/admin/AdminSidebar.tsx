'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  Briefcase,
  ChevronsLeft,
  ChevronsRight,
  ExternalLink,
  FileText,
  FolderOpen,
  Hash,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Search,
  ShieldCheck,
  Sun,
  User,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';

import { getActiveSectionId, isNavGroup, navigation } from '@/config/admin-nav';
import type { NavChild } from '@/config/admin-nav';
import { securityHref, useNavCounts } from '@/config/admin-sidebar';
import { adminPanel, adminRoutes } from '@/config/routes';
import { siteConfig } from '@/config/site';
import { TokenBalance } from '@/core/components/TokenBalance';
import {
  CommandPalette,
  useCommandPaletteShortcut,
} from '@/core/components/dashboard/CommandPalette';
import { NotificationBell } from '@/core/components/dashboard/NotificationBell';
import { OrgSwitcher } from '@/core/components/dashboard/OrgSwitcher';
import { flatNavItems, visibleNavigation } from '@/core/config/admin-nav';
import { useCloseOnClickOutside } from '@/core/hooks/useCloseOnClickOutside';
import { IS_ACTIVE, activeAria } from '@/core/lib/active-props';
import { leaveBrowserAlerts } from '@/core/lib/notifications/leave-browser-alerts';
import { usePreferencesStore } from '@/core/store/preferences-store';
import { useSidebarStore } from '@/core/store/sidebar-store';
import { useThemeStore } from '@/core/store/theme-store';
import { signOut, useSession } from '@/lib/auth-client';
import { ORGANIZATIONS_VISIBLE } from '@/lib/constants';
import { dataTranslations, useAdminTranslations } from '@/lib/translations';
import { cn } from '@/lib/utils';

/* ── Helpers ── */

function isChildActive(
  child: NavChild,
  siblings: NavChild[],
  pathname: string
): boolean {
  if (pathname === child.href) return true;
  if (pathname.startsWith(child.href + '/')) {
    const hasBetterMatch = siblings.some(
      (s) =>
        s.href !== child.href &&
        (pathname === s.href || pathname.startsWith(s.href + '/'))
    );
    return !hasBetterMatch;
  }
  return false;
}

function RoleBadge({ role }: { role: string }) {
  const classMap: Record<string, string> = {
    superadmin: 'role-badge role-superadmin',
    admin: 'role-badge role-admin',
    editor: 'role-badge role-editor',
    user: 'role-badge role-user',
  };
  return <span className={classMap[role] ?? classMap.user}>{role}</span>;
}

const themeOrder = ['light', 'dark', 'system'] as const;
const themeIcons = { light: Sun, dark: Moon, system: Monitor } as const;
const _d = dataTranslations('General');
const themeLabels = {
  light: _d('Light'),
  dark: _d('Dark'),
  system: _d('System'),
};

/* ── Main Component ── */

export function AdminSidebar() {
  const __ = useAdminTranslations();
  const pathname = usePathname();
  const router = useRouter();
  const {
    isOpen,
    closeSidebar,
    toggleSidebar,
    isL2Collapsed,
    toggleL2Collapsed,
  } = useSidebarStore();
  const { data: session } = useSession();
  const { theme, setTheme, initTheme } = useThemeStore();
  const userRole = (session?.user as Record<string, unknown> | undefined)
    ?.role as string | undefined;
  const menu = useMemo(
    () => visibleNavigation(navigation, userRole),
    [userRole]
  );
  const paletteNavItems = useMemo(() => flatNavItems(menu), [menu]);
  const waiting = useNavCounts(!!userRole);

  // Command palette state
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const openPalette = useCallback(() => setCommandPaletteOpen(true), []);
  const closePalette = useCallback(() => setCommandPaletteOpen(false), []);
  useCommandPaletteShortcut(openPalette);

  // User popover state
  const [userPopoverOpen, setUserPopoverOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);
  const avatarBtnRef = useRef<HTMLButtonElement>(null);

  // Theme init
  useEffect(() => {
    return initTheme();
  }, [initTheme]);

  // The avatar button lives outside the popover; excluding it keeps its own
  // onClick as the single toggle instead of close-then-reopen.
  useCloseOnClickOutside(popoverRef, () => setUserPopoverOpen(false), {
    enabled: userPopoverOpen,
    excludeRefs: [avatarBtnRef],
  });

  // Close popover when mobile overlay state changes (adjust state during render, React docs pattern)
  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);
  if (prevIsOpen !== isOpen) {
    setPrevIsOpen(isOpen);
    if (userPopoverOpen) setUserPopoverOpen(false);
  }

  // Active section
  const activeSectionId = getActiveSectionId(pathname);
  const activeItem = useMemo(
    () => menu.find((item) => item.id === activeSectionId),
    [menu, activeSectionId]
  );
  const hasLevel2 = activeItem && isNavGroup(activeItem);

  // Theme cycling, persist to DB for cross-device sync
  const preferencesSet = usePreferencesStore((s) => s.set);
  function cycleTheme() {
    const idx = themeOrder.indexOf(theme);
    const next = themeOrder[(idx + 1) % themeOrder.length];
    setTheme(next);
    preferencesSet('theme.admin', next);
  }

  async function handleSignOut() {
    await leaveBrowserAlerts();
    await signOut();
    // Hard navigation (same as the public UserMenu): a client-side push keeps
    // the react-query cache, and every cached admin query, alive for the
    // next person who signs in on this tab.
    window.location.href = adminRoutes.login;
  }

  const ThemeIcon = themeIcons[theme];
  const logoLetter = siteConfig.name.charAt(0).toUpperCase();

  /* ── Rail content (shared between desktop and mobile) ── */
  function renderRailNav(onPhone = false) {
    return menu.map((item) => {
      const Icon = item.icon;
      const isActive = item.id === activeSectionId;

      if (isNavGroup(item)) {
        const firstChild = item.children[0];
        const hasWork = item.children.some(
          ({ countKey }) => countKey && waiting?.[countKey]
        );
        return (
          <button
            key={item.id}
            type="button"
            title={item.name}
            onClick={() => {
              if (firstChild) router.push(firstChild.href);
              // The phone menu stays open: the entries of the group appear beside the icons.
              if (!onPhone) closeSidebar();
            }}
            className={cn('dash-rail-btn relative', isActive && IS_ACTIVE)}
            {...activeAria(isActive, 'nav')}
          >
            <Icon className="h-5 w-5" />
            {hasWork && (
              <span
                aria-hidden
                className="absolute top-1 right-1 size-1.5 rounded-full bg-brand-500"
              />
            )}
          </button>
        );
      }

      return (
        <Link
          key={item.id}
          href={item.href}
          title={item.name}
          onClick={closeSidebar}
          className={cn('dash-rail-btn', isActive && IS_ACTIVE)}
          {...activeAria(isActive, 'nav')}
        >
          <Icon className="h-5 w-5" />
        </Link>
      );
    });
  }

  function renderRailBottom() {
    return (
      <>
        <TokenBalance href={adminPanel.settingsBilling} />
        <NotificationBell notificationsHref={adminPanel.notifications} />
        <button
          type="button"
          title={__('Search')}
          onClick={openPalette}
          className="dash-rail-btn"
        >
          <Search className="h-5 w-5" />
        </button>
        <button
          type="button"
          title={`${__('Theme')}: ${__(themeLabels[theme])}`}
          onClick={cycleTheme}
          className="dash-rail-btn"
        >
          <ThemeIcon className="h-5 w-5" />
        </button>
        <div className="relative">
          <button
            ref={avatarBtnRef}
            type="button"
            title={session?.user?.name ?? __('User')}
            onClick={() => setUserPopoverOpen((v) => !v)}
            className="dash-rail-btn"
          >
            <User className="h-5 w-5" />
          </button>
          {userPopoverOpen && (
            <div ref={popoverRef} className="dash-user-popover">
              {session?.user && (
                <div className="px-3 py-2">
                  <div className="truncate text-sm font-medium text-(--text-primary)">
                    {session.user.name ?? session.user.email}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-(--text-muted)">
                    {session.user.email}
                  </div>
                  {userRole && (
                    <div className="mt-1.5">
                      <RoleBadge role={userRole} />
                    </div>
                  )}
                </div>
              )}
              <div className="mt-1 border-t border-(--border-secondary) pt-1">
                <button
                  type="button"
                  onClick={() => window.location.assign(securityHref)}
                  className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-(--text-secondary) hover:bg-(--surface-inset)"
                >
                  <ShieldCheck className="h-4 w-4" />
                  {__('Security')}
                </button>
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-(--text-secondary) hover:bg-(--surface-inset) hover:text-(--text-primary)"
                >
                  <LogOut className="h-4 w-4" />
                  {__('Sign Out')}
                </button>
              </div>
            </div>
          )}
        </div>
      </>
    );
  }

  function renderLevel2(onPhone = false) {
    if (!activeItem || !isNavGroup(activeItem)) return null;
    // Collapsing is for the fixed panel of a wide screen, the phone menu always shows the names.
    const collapsed = isL2Collapsed && !onPhone;
    const CollapseIcon = collapsed ? ChevronsRight : ChevronsLeft;
    return (
      <>
        <div className="mb-1 flex items-center justify-between">
          <div className={cn('dash-nav-title', collapsed && 'sr-only')}>
            {activeItem.name}
          </div>
          {!onPhone && (
            <button
              type="button"
              onClick={toggleL2Collapsed}
              className="dash-rail-btn !h-7 !w-7"
              title={collapsed ? __('Expand panel') : __('Collapse panel')}
            >
              <CollapseIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <nav className="flex flex-col gap-0.5">
          {activeItem.children.map((child) => {
            const Icon = child.icon;
            const active = isChildActive(child, activeItem.children, pathname);
            const count = child.countKey ? waiting?.[child.countKey] : 0;
            return (
              <Link
                key={child.href}
                href={child.href}
                onClick={closeSidebar}
                title={collapsed ? child.name : undefined}
                className={cn('dash-sidebar-link', active && IS_ACTIVE)}
                {...activeAria(active, 'nav')}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {!collapsed && <span>{child.name}</span>}
                {!collapsed && !!count && (
                  <span className="ml-auto rounded-full bg-brand-500/15 px-1.5 text-xs text-brand-500 tabular-nums">
                    {count > 999 ? '999+' : count}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>
      </>
    );
  }

  return (
    <>
      {/* ── Desktop Rail ── */}
      <aside className="dash-rail hidden xl:flex">
        <Link href={adminRoutes.home} className="dash-rail-logo">
          {logoLetter}
        </Link>
        {ORGANIZATIONS_VISIBLE && (
          <OrgSwitcher manageOrgsHref={adminPanel.organizations} />
        )}
        <div className="dash-rail-nav">{renderRailNav()}</div>
        <div className="dash-rail-bottom">
          <a
            href="/"
            target="_blank"
            rel="noopener noreferrer"
            className="dash-rail-btn"
            title={__('View site')}
          >
            <ExternalLink size={16} />
          </a>
          {renderRailBottom()}
        </div>
      </aside>

      {/* ── Desktop Level 2 Panel (always mounted for transition) ── */}
      <aside
        className={cn(
          'dash-nav hidden transition-[translate,opacity,width] duration-300 ease-in-out xl:block',
          hasLevel2
            ? 'translate-x-0 opacity-100'
            : 'pointer-events-none -translate-x-full opacity-0',
          hasLevel2 && isL2Collapsed && 'dash-nav-collapsed'
        )}
      >
        {hasLevel2 && renderLevel2()}
      </aside>

      {/* ── Mobile Top Bar ── */}
      <div className="dash-mobile-topbar xl:hidden">
        <button
          type="button"
          onClick={toggleSidebar}
          className="dash-rail-btn"
          aria-label={__('Menu')}
          aria-expanded={isOpen}
        >
          <Menu className="h-5 w-5" />
        </button>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={openPalette}
            className="dash-rail-btn"
            aria-label={__('Search')}
          >
            <Search className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* ── Mobile Overlay ── */}
      {isOpen && (
        <>
          <div
            className="fixed inset-0 z-[55] bg-(--surface-overlay) xl:hidden"
            onClick={closeSidebar}
          />
          <div className="fixed inset-y-0 left-0 z-[60] flex xl:hidden">
            {/* Mobile Rail, inline layout instead of reusing .dash-rail (which is position:fixed) */}
            <aside className="dash-mobile-rail">
              <Link
                href={adminRoutes.home}
                onClick={closeSidebar}
                className="dash-rail-logo"
              >
                {logoLetter}
              </Link>
              {ORGANIZATIONS_VISIBLE && (
                <OrgSwitcher manageOrgsHref={adminPanel.organizations} />
              )}
              <div className="dash-rail-nav">{renderRailNav(true)}</div>
              <div className="dash-rail-bottom">
                <a
                  href="/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="dash-rail-btn"
                  title={__('View site')}
                >
                  <ExternalLink size={16} />
                </a>
                {renderRailBottom()}
              </div>
            </aside>
            {/* Mobile Level 2 */}
            {hasLevel2 && (
              <aside className="w-[220px] overflow-y-auto border-r border-(--border-primary) bg-(--surface-secondary) p-4 pt-4">
                {renderLevel2(true)}
              </aside>
            )}
          </div>
        </>
      )}

      {/* ── Command Palette ── */}
      <CommandPalette
        open={commandPaletteOpen}
        onClose={closePalette}
        navItems={paletteNavItems}
        contentTypeIcons={{
          page: FileText,
          blog: FileText,
          category: FolderOpen,
          tag: Hash,
          portfolio: Briefcase,
        }}
      />
    </>
  );
}
