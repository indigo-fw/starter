const extraKeys = [
  'fpr',
  'click_id',
  'binomid',
  'utm_term',
  'utm_content',
] as const;
/** Link parameters that name a partner. */
export const partnerKeys = ['ref', 'fpr', 'click_id', 'binomid'] as const;
/** Whether a stored visit names a partner or an inviting member. Unreadable text names nobody. */
export function namesPartner(stored: string): boolean {
  try {
    const data: unknown = JSON.parse(stored);
    return (
      !!data &&
      typeof data === 'object' &&
      [...partnerKeys, 'invite'].some(
        (key) => !!(data as Record<string, unknown>)[key]
      )
    );
  } catch {
    return false;
  }
}
// Match the staff report's privacy filter before saving labels. Reject the
// whole unsafe value, including any query hidden beyond the storage limit.
export function campaignValue(
  raw: string | null | undefined,
  limit: 255 | 500 = 255
) {
  if (!raw || /[\p{Cc}@/:?=#&\\]|%[a-f0-9]{2}/iu.test(raw)) return;
  const text = raw
    .trim()
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/, '');
  if (!text || /\p{Cs}/u.test(text)) return;
  return text;
}

export function marketingOrigin(value?: string) {
  if (!value || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password
    )
      return url.origin;
  } catch {
    return;
  }
}
export const privateEntry =
  /^(account|auth|api|admin|dashboard|user|support|reset|verify|login|confirm|checkout|payment|conversation|chat|invite|library|billing|private|password|token|callback)(-|$)/i;
function landing(value: string | undefined) {
  if (
    !value ||
    value.length > 2048 ||
    !value.startsWith('/') ||
    value.startsWith('//')
  )
    return;
  // Store a public entry segment, never a resource ID, return path or callback parameter.
  const path = value.split(/[?#]/, 1)[0] ?? '';
  if (path === '/') return '/';
  const segments = path.split('/').filter(Boolean);
  const locale = /^[a-z]{2}(?:-[a-z]{2})?$/i.test(segments[0] ?? '')
    ? segments.shift()
    : undefined;
  const first = segments[0];
  if (!first) return locale ? '/' + locale : '/';
  if (
    !/^[a-z][a-z0-9-]{0,62}$/i.test(first) ||
    /[a-f0-9]{12}/i.test(first) ||
    privateEntry.test(first)
  )
    return;
  return '/' + (locale ? locale + '/' : '') + first;
}
export function marketingExtras(input?: Record<string, unknown> | null) {
  const result: Record<string, string> = {};
  if (!input || Array.isArray(input)) return result;
  const text = (key: string) => {
    const value = input[key];
    return typeof value === 'string' ? value : undefined;
  };
  for (const key of extraKeys) {
    const raw = text(key);
    const value =
      key === 'utm_term' || key === 'utm_content'
        ? campaignValue(raw)
        : raw?.trim();
    if (value) result[key] = value.slice(0, 255);
  }
  // Match a numeric campaign offer only to its own complete network click.
  // This is a label, never authority to create a referral or pay a commission.
  const offer = text('offer_id');
  if (
    result.click_id &&
    result.click_id === input.click_id &&
    !/[\s\p{Cc}]/u.test(result.click_id) &&
    !['fpr', 'binomid', 'ref'].some((key) => Object.hasOwn(input, key)) &&
    offer &&
    /^[1-9][0-9]{0,49}$/.test(offer)
  )
    result.offer_id = offer;
  const referrer = marketingOrigin(text('referrer'));
  if (referrer) result.referrer = referrer;
  const entry = landing(text('landing_page'));
  if (entry) result.landing_page = entry;
  return result;
}
