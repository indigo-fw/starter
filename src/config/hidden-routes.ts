/**
 * Pages of the template that this project does not offer, for example '/showcase'.
 * The site search leaves them out. The list is empty: every page is offered.
 */
const hiddenRoutes: readonly string[] = [];

/** `path` carries no language prefix. */
export function isHiddenRoute(path: string): boolean {
  const lower = path.toLowerCase();
  return hiddenRoutes.some(
    (route) => lower === route || lower.startsWith(route + '/')
  );
}
