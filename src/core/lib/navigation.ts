export interface PublicNavigationItem {
  label: string;
  url: string;
  /** Build availability only; links never grant runtime access. */
  requires?: readonly string[];
}

export interface PublicNavigationGroup {
  label: string;
  items: readonly PublicNavigationItem[];
}

export interface PublicNavigationConfig {
  /** Undefined retains the template's CMS/category fallback. An empty array hides it. */
  primary?: readonly PublicNavigationItem[];
  footerGroups?: readonly PublicNavigationGroup[];
  /** Null bypasses the CMS menu. Undefined retains the main menu. */
  cmsMenuSlug?: string | null;
  showCategoryLinks?: boolean;
  showRss?: boolean;
  showAdminLink?: boolean;
  showFrameworkCredit?: boolean;
}

export function availableNavigationItems(
  items: readonly PublicNavigationItem[],
  installedModules: readonly string[]
): PublicNavigationItem[] {
  return items.filter(
    (item) =>
      item.requires?.every((id) => installedModules.includes(id)) ?? true
  );
}
