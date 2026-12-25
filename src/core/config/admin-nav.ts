/**
 * Admin navigation interfaces and helpers.
 * Engine-side — no project-specific data. Functions accept
 * a navigation array parameter so they stay pure.
 */
import { type AdminSection, Policy, isSuperAdmin } from '../policy';

export interface NavChild {
  name: string;
  href: string;
  icon: React.ElementType;
  /** Shown only to staff who may open this section. */
  section?: AdminSection;
  /** Only the highest role can open it. */
  superadmin?: boolean;
  /** Key of the number of waiting items shown beside the name. */
  countKey?: string;
}

export interface NavLink {
  id: string;
  name: string;
  href: string;
  icon: React.ElementType;
  section?: AdminSection;
}

export interface NavGroup {
  id: string;
  name: string;
  icon: React.ElementType;
  /** Applies to every child that does not name its own section. */
  section?: AdminSection;
  children: NavChild[];
}

export type NavItem = NavLink | NavGroup;

export function isNavGroup(item: NavItem): item is NavGroup {
  return 'children' in item;
}

/** What one role can open. The backend checks every request again. */
export function visibleNavigation(nav: NavItem[], role?: string | null) {
  const policy = Policy.for(role);
  const may = (section?: AdminSection) =>
    !section || policy.can(`section.${section}`);
  return nav.flatMap<NavItem>((item) => {
    if (!isNavGroup(item)) return may(item.section) ? [item] : [];
    const children = item.children.filter(
      (child) =>
        may(child.section ?? item.section) &&
        (!child.superadmin || isSuperAdmin(role))
    );
    return children.length ? [{ ...item, children }] : [];
  });
}

/** Flatten navigation into a flat list for search/command palette */
export function flatNavItems(
  nav: NavItem[]
): { name: string; href: string; icon: React.ElementType; group?: string }[] {
  const items: {
    name: string;
    href: string;
    icon: React.ElementType;
    group?: string;
  }[] = [];
  for (const item of nav) {
    if (isNavGroup(item)) {
      for (const child of item.children) {
        items.push({ ...child, group: item.name });
      }
    } else {
      items.push(item);
    }
  }
  return items;
}

/**
 * Determine the active section ID from the current pathname.
 * Checks top-level links first, then groups (match child hrefs).
 * This ensures /dashboard/cms/activity matches the 'activity' NavLink,
 * not the 'content' NavGroup (since Activity is a top-level link).
 */
export function getActiveSectionId(
  nav: NavItem[],
  pathname: string
): string | null {
  // First pass: check top-level links (exact or prefix match)
  // This catches single-page sections like Activity before groups can claim them
  for (const item of nav) {
    if (!isNavGroup(item)) {
      if (item.href === '/dashboard') {
        if (pathname === '/dashboard') return item.id;
      } else if (
        pathname === item.href ||
        pathname.startsWith(item.href + '/')
      ) {
        return item.id;
      }
    }
  }

  // Second pass: the longest matching child wins, so /settings never claims /settings/billing
  let found: { id: string; length: number } | null = null;
  for (const item of nav) {
    if (!isNavGroup(item)) continue;
    for (const child of item.children)
      if (
        (pathname === child.href || pathname.startsWith(child.href + '/')) &&
        child.href.length > (found?.length ?? 0)
      )
        found = { id: item.id, length: child.href.length };
  }
  return found?.id ?? null;
}

/** Get a nav item by its ID */
export function getNavItem(nav: NavItem[], id: string): NavItem | undefined {
  return nav.find((item) => item.id === id);
}
