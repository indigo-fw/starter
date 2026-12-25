const MAX_REDIRECT_LENGTH = 500;
/** Schemes a browser would run or open itself instead of handing the code to an application. */
const FORBIDDEN_SCHEMES =
  /^(?:javascript|data|blob|file|filesystem|vbscript|about|view-source|ftp|ws|wss|mailto|tel|sms|intent|chrome|edge|resource):$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** HTTPS, a loopback address of the own computer, or the private scheme of an installed app. */
export function isSafeRedirect(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > MAX_REDIRECT_LENGTH ||
    // The plugin stores the list joined by commas.
    /[,\s\\#]/.test(value)
  )
    return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname);
  return !FORBIDDEN_SCHEMES.test(url.protocol);
}
