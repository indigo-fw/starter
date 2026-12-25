/**
 * True when the browser sent the request from a page on the same host.
 *
 * Compare with the Host header, never with `request.url`. Behind a proxy Next.js
 * builds that URL from the internal host name and port of the server process.
 */
export function sentFromSameHost(headers: Headers): boolean {
  const origin = headers.get('origin');
  const host = headers.get('host');
  return (
    !!origin &&
    !!host &&
    URL.canParse(origin) &&
    new URL(origin).host === host.toLowerCase()
  );
}
