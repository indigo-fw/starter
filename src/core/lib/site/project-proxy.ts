import type { NextRequest, NextResponse } from 'next/server';

import type { auth } from '@/lib/auth';
import type { Locale } from '@/lib/constants';

/**
 * What a project may add to the request pipeline in `src/proxy.ts`. The project fills this in
 * `src/config/proxy.ts`, so the pipeline itself stays the same file in every project.
 *
 * Nothing here runs before the host check, the rate limits, or the dashboard and account gates,
 * and nothing here can answer an API or dashboard address. The proxy loads on every request:
 * import heavy code (database, renderers) inside `handle` with `await import()`.
 */
export interface ProjectProxy {
  /** Extra hosts per directive, separated by spaces. They are added to the policy of the framework. */
  cspSources?: Partial<Record<CspDirective, string>>;
  /** A complete own Content-Security-Policy for a page, or null for the normal one. */
  pagePolicy?: (path: string, nonce: string) => string | null;
  /**
   * Files that are served as they are, without a language redirect. Match the whole path and
   * do not use the `g` flag. Addresses below the account are never public.
   */
  publicFiles?: readonly RegExp[];
  /** Pages of the template that the project does not offer. They answer 404 in the site frame. */
  isHidden?: (path: string) => boolean;
  /** Answers a page address before the language step. Null leaves it to the framework. */
  handle?: (context: ProjectRequest) => Promise<ProjectAnswer | null>;
}

export type CspDirective =
  | 'script-src'
  | 'style-src'
  | 'img-src'
  | 'media-src'
  | 'font-src'
  | 'connect-src'
  | 'frame-src'
  | 'form-action';

export interface ProjectRequest {
  request: NextRequest;
  /** The path without a language prefix. */
  path: string;
  /** The language prefix of the address. */
  urlLocale: Locale | undefined;
  /** The language the visitor gets: the address, then the stored choice, then the default. */
  locale: Locale;
  /** The verified session. One lookup per request, shared with the framework. */
  session: () => Promise<Awaited<ReturnType<typeof auth.api.getSession>>>;
}

/**
 * A response ends the request. A page continues through the language step like any other page,
 * with extra response headers. `hideQuery` keeps the query out of language redirects and out of
 * the `x-search` header, for addresses that carry a private code.
 */
export type ProjectAnswer =
  | { response: NextResponse }
  | { page: { headers?: Record<string, string>; hideQuery?: boolean } };
