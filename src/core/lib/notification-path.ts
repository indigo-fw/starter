/** Inbox destinations are application paths, including on branded hosts.
 * Return the original path only after checking the normalized URL as well. */
export function notificationPath(
  value: string | null | undefined
): string | null {
  if (
    !value ||
    value.length > 2048 ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    return null;
  try {
    const url = new URL(value, 'https://inbox.invalid');
    if (url.origin !== 'https://inbox.invalid' || url.pathname.startsWith('//'))
      return null;
    return value;
  } catch {
    return null;
  }
}
