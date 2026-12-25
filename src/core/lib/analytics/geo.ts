import { BlockList, isIP } from 'node:net';

import { createLogger } from '@/core/lib/infra/logger';

const logger = createLogger('geo');
/** Loopback, private, carrier and link-local networks: no service knows their region. */
const localAddresses = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const)
  localAddresses.addSubnet(network, prefix, 'ipv4');
localAddresses.addAddress('::1', 'ipv6');
localAddresses.addAddress('::', 'ipv6');
localAddresses.addSubnet('fc00::', 7, 'ipv6');
localAddresses.addSubnet('fe80::', 10, 'ipv6');

export interface GeoData {
  country?: string; // ISO 3166-1 alpha-2 (e.g., 'US', 'DE')
  state?: string; // ISO 3166-2 region code without the country (e.g., 'CA', 'BY')
  timezone?: string; // IANA timezone (e.g., 'America/Los_Angeles')
  currency?: string; // ISO 4217 currency code (e.g., 'USD', 'EUR')
}

/**
 * Extract geo data from request headers.
 * Priority: Cloudflare headers (instant) → ip-api.com fallback (2s timeout).
 */
export async function detectGeo(
  headers: Headers,
  ip?: string
): Promise<GeoData> {
  // Try Cloudflare headers first (free, instant, no API call)
  const cfCountry = headers.get('cf-ipcountry');
  const cfRegion = headers.get('cf-region-code'); // Cloudflare Enterprise only
  const cfTimezone = headers.get('cf-timezone'); // Cloudflare Enterprise only

  const version = ip ? isIP(ip) : 0;
  // Native matching includes expanded IPv6 and IPv4-mapped loopback addresses.
  const publicIp =
    ip && version && !localAddresses.check(ip, version === 6 ? 'ipv6' : 'ipv4')
      ? ip
      : undefined;

  if (cfCountry && cfCountry !== 'XX' && cfCountry !== 'T1') {
    const country = cfCountry.toUpperCase();
    // Age rules differ between US states, and Cloudflare names the state only on Enterprise.
    const found =
      !cfRegion && country === 'US' && publicIp
        ? await fetchGeoFromIpApi(publicIp)
        : undefined;
    return {
      country,
      state: cfRegion ?? found?.state,
      timezone: cfTimezone ?? found?.timezone,
      currency: countryCurrency(country),
    };
  }

  // Fallback: ip-api.com (free for non-commercial, 45 req/min)
  if (publicIp) return fetchGeoFromIpApi(publicIp);

  return {};
}

const CACHE_SIZE = 5000;
const FOUND_MS = 6 * 60 * 60 * 1000;
const FAILED_MS = 60 * 1000;
const lookups = new Map<string, { until: number; result: Promise<GeoData> }>();

/** Every page may ask for the same visitor, and the free service allows 45 questions a minute. */
function fetchGeoFromIpApi(ip: string): Promise<GeoData> {
  const known = lookups.get(ip);
  if (known && known.until > Date.now()) return known.result;
  lookups.delete(ip);
  const oldest = lookups.size >= CACHE_SIZE && lookups.keys().next();
  if (oldest && !oldest.done) lookups.delete(oldest.value);
  const entry = { until: Date.now() + FAILED_MS, result: askIpApi(ip) };
  lookups.set(ip, entry);
  void entry.result.then((geo) => {
    if (geo.country) entry.until = Date.now() + FOUND_MS;
  });
  return entry.result;
}

/** For tests only. */
export function forgetGeoLookups() {
  lookups.clear();
}

/**
 * Lookup geo data from ip-api.com.
 * Free tier: 45 requests/minute, HTTP only (no HTTPS on free).
 * Returns empty object on failure (fail-open).
 */
async function askIpApi(ip: string): Promise<GeoData> {
  try {
    const res = await fetch(
      `http://ip-api.com/json/${ip}?fields=status,country,countryCode,region,timezone,currency`,
      { signal: AbortSignal.timeout(2000) }
    );

    if (!res.ok) return {};

    const data = (await res.json()) as {
      status: string;
      countryCode?: string;
      region?: string;
      timezone?: string;
      currency?: string;
    };

    if (data.status !== 'success') return {};

    return {
      country: data.countryCode,
      state: data.region ?? undefined,
      timezone: data.timezone ?? undefined,
      currency: data.currency ?? undefined,
    };
  } catch (err) {
    logger.warn('ip-api.com lookup failed', { error: String(err) });
    return {};
  }
}

/** Map country code to likely currency (common cases) */
function countryCurrency(countryCode: string): string | undefined {
  const map: Record<string, string> = {
    US: 'USD',
    GB: 'GBP',
    CA: 'CAD',
    AU: 'AUD',
    JP: 'JPY',
    CH: 'CHF',
    CN: 'CNY',
    IN: 'INR',
    BR: 'BRL',
    MX: 'MXN',
    KR: 'KRW',
    SE: 'SEK',
    NO: 'NOK',
    DK: 'DKK',
    PL: 'PLN',
    CZ: 'CZK',
    HU: 'HUF',
    RO: 'RON',
    BG: 'BGN',
    HR: 'EUR',
    // EU countries → EUR
    DE: 'EUR',
    FR: 'EUR',
    ES: 'EUR',
    IT: 'EUR',
    NL: 'EUR',
    BE: 'EUR',
    AT: 'EUR',
    IE: 'EUR',
    PT: 'EUR',
    FI: 'EUR',
    GR: 'EUR',
    SK: 'EUR',
    SI: 'EUR',
    LT: 'EUR',
    LV: 'EUR',
    EE: 'EUR',
    LU: 'EUR',
    MT: 'EUR',
    CY: 'EUR',
    // More
    RU: 'RUB',
    UA: 'UAH',
    TR: 'TRY',
    ZA: 'ZAR',
    NZ: 'NZD',
    SG: 'SGD',
    HK: 'HKD',
    TW: 'TWD',
    TH: 'THB',
    MY: 'MYR',
    PH: 'PHP',
    ID: 'IDR',
    VN: 'VND',
    SA: 'SAR',
    AE: 'AED',
    IL: 'ILS',
    EG: 'EGP',
    NG: 'NGN',
    KE: 'KES',
    AR: 'ARS',
    CL: 'CLP',
    CO: 'COP',
    PE: 'PEN',
  };
  return map[countryCode];
}
