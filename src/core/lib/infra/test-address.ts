/** Localhost, private networks and host names which call themselves staging, test and so on. */
export function isTestAddress(address: string): boolean {
  if (!URL.canParse(address)) return true;
  const host = new URL(address).hostname.toLowerCase();
  return (
    /^(localhost|\[.*\]|127\..*|10\..*|192\.168\..*|172\.(1[6-9]|2\d|3[01])\..*)$/.test(
      host
    ) ||
    /\.(localhost|local|test|internal)$/.test(host) ||
    host
      .split('.')
      .slice(0, -1)
      .some((label) =>
        label
          .split('-')
          .some((part) =>
            /^(staging|stage|stg|dev|test|testing|qa|preview|sandbox|demo|local)\d*$/.test(
              part
            )
          )
      )
  );
}
