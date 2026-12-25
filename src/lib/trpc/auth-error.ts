/** A caller may own its sign-in handoff; this does not change server authorization. */
export function shouldRedirectAuthError(
  error: unknown,
  meta?: Readonly<Record<string, unknown>>
): boolean {
  if (
    meta?.handlesAuthError === true ||
    !error ||
    typeof error !== 'object' ||
    !('data' in error)
  )
    return false;
  const data = error.data;
  return (
    data !== null &&
    typeof data === 'object' &&
    'code' in data &&
    data.code === 'UNAUTHORIZED'
  );
}
