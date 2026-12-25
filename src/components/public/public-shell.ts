import type { ComponentProps, ComponentType, ReactNode } from 'react';

import type { DeferredGlobalUI } from './DeferredGlobalUI';

import type { ConsentProvider } from '@/core/lib/consent/context';
import type { PublicNavigationItem } from '@/core/lib/navigation';
import type { Locale } from '@/lib/constants';

export interface PublicShellRequest {
  /** The site of this request. `primary` is the site the deployment is configured for. */
  brand: { name: string; primary: boolean };
  locale: Locale;
}

/**
 * What a project may change in the frame of the public pages. The project fills this in
 * `src/config/public-shell.tsx`, so the layout itself stays the same file in every project.
 * Every part is optional, and the layout renders its own for each one that is left out.
 */
export interface PublicShell {
  /** Used in place of the consent provider, around the whole page. */
  ConsentProvider?: ComponentType<
    Pick<ComponentProps<typeof ConsentProvider>, 'initialConsent' | 'children'>
  >;
  /** Extra classes of the wrapper. */
  className?: string;
  /** Used in place of the header with its menus. */
  header?: ReactNode;
  /** Items of the mobile menu, which then opens on every screen. Without /store the cart is hidden. */
  menu?: readonly PublicNavigationItem[];
  /** Between the header and the banners above the page. */
  afterHeader?: ReactNode;
  /** Used in place of the footer. */
  footer?: ReactNode;
  /** Behind the footer, for parts without an own place on the page. */
  afterFooter?: ReactNode;
  /** Extra options of the dialogs and banners that load after the page. */
  globalUi?: Partial<ComponentProps<typeof DeferredGlobalUI>>;
}
