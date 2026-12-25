/**
 * Pathnames of this project, merged into `src/i18n/routing.ts`. Add every own public route here:
 * the typed `Link` from `@/i18n/navigation` accepts only listed paths. Repeat no path of the
 * framework.
 */
export const projectPathnames = {} as const satisfies Record<
  `/${string}`,
  `/${string}`
>;
