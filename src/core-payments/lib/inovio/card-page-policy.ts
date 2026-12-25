import { cardPagePath, cardReportPath } from './paths';

/**
 * Browser policy of the card page. The only outside addresses are the card
 * token service and 3-D Secure, and no analytics script may run next to a card.
 * Set it as `pagePolicy` in src/config/proxy.ts. Null leaves another page alone.
 */
export function cardPagePolicy(
  path: string | undefined,
  nonce: string
): string | null {
  if (!path?.startsWith(cardPagePath)) return null;
  const custom = process.env.INOVIO_API_BASE?.trim();
  const local =
    custom && URL.canParse(custom)
      ? /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.exec(
          new URL(custom).origin
        )?.[0]
      : undefined;
  const gateway = local ?? 'https://api.inoviopay.com';
  const development = process.env.NODE_ENV === 'development';
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'${development ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src 'self'${development ? ' ws: wss:' : ''} ${gateway}`,
    `frame-src https://*.cardinalcommerce.com https://*.cardinaltrusted.com${local ? ' ' + local : ''}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    // The customer's own bank finishes 3-D Secure, so its address is not known here.
    `form-action 'self' https:${local ? ' ' + local : ''}`,
    'report-uri ' + cardReportPath,
  ].join('; ');
}
