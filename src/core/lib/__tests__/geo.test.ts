// @vitest-environment node
import { detectGeo, forgetGeoLookups } from '../analytics/geo';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

const fetchGeo = vi.fn<typeof fetch>();
beforeEach(() => {
  forgetGeoLookups();
  fetchGeo.mockReset();
  fetchGeo.mockResolvedValue(new Response('{}', { status: 503 }));
  vi.stubGlobal('fetch', fetchGeo);
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  undefined,
  '',
  'not-an-address',
  'localhost',
  '127.0.0.1',
  '127.20.30.40',
  '0.0.0.0',
  '0.1.2.3',
  '::',
  '::1',
  '0:0:0:0:0:0:0:1',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '::ffff:127.20.30.40',
  '::ffff:0.0.0.0',
  '10.1.2.3',
  '172.21.0.1',
  '::ffff:172.21.0.1',
  '192.168.1.5',
  '100.64.0.9',
  '169.254.1.1',
  'fd00::5',
  'fe80::1',
])(
  'never looks up invalid, private, loopback or unspecified fallback address %s',
  async (ip) => {
    expect(await detectGeo(new Headers(), ip)).toEqual({});
    expect(fetchGeo).not.toHaveBeenCalled();
  }
);

it.each(['8.8.8.8', '2606:4700:4700::1111'])(
  'preserves lookup and result handling for public address %s',
  async (ip) => {
    fetchGeo.mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'success',
          countryCode: 'DE',
          region: 'BE',
          timezone: 'Europe/Berlin',
          currency: 'EUR',
        })
      )
    );
    expect(await detectGeo(new Headers(), ip)).toEqual({
      country: 'DE',
      state: 'BE',
      timezone: 'Europe/Berlin',
      currency: 'EUR',
    });
    expect(fetchGeo).toHaveBeenCalledTimes(1);
    expect(fetchGeo).toHaveBeenCalledWith(
      `http://ip-api.com/json/${ip}?fields=status,country,countryCode,region,timezone,currency`,
      { signal: expect.any(AbortSignal) }
    );
  }
);

it('preserves trusted Cloudflare metadata priority without any fallback request', async () => {
  expect(
    await detectGeo(
      new Headers({
        'cf-ipcountry': 'sk',
        'cf-region-code': 'BL',
        'cf-timezone': 'Europe/Bratislava',
      }),
      '::1'
    )
  ).toEqual({
    country: 'SK',
    state: 'BL',
    timezone: 'Europe/Bratislava',
    currency: 'EUR',
  });
  expect(fetchGeo).not.toHaveBeenCalled();
});

it('asks for the state of a US visitor when Cloudflare does not name it', async () => {
  fetchGeo.mockResolvedValue(
    new Response(
      JSON.stringify({ status: 'success', countryCode: 'US', region: 'TX' })
    )
  );
  const headers = new Headers({ 'cf-ipcountry': 'US' });
  expect(await detectGeo(headers, '8.8.8.8')).toMatchObject({
    country: 'US',
    state: 'TX',
  });
  fetchGeo.mockRejectedValue(new TypeError('Synthetic unavailable provider'));
  expect(await detectGeo(headers, '8.8.4.4')).toMatchObject({ country: 'US' });
  expect(await detectGeo(headers, '127.0.0.1')).toMatchObject({
    country: 'US',
  });
  expect(fetchGeo).toHaveBeenCalledTimes(2);
});

it('preserves an empty result on a public-address provider failure', async () => {
  fetchGeo.mockRejectedValue(new TypeError('Synthetic unavailable provider'));
  expect(await detectGeo(new Headers(), '8.8.8.8')).toEqual({});
  expect(fetchGeo).toHaveBeenCalledTimes(1);
});

it('asks once for one address and repeats a failed question only after a minute', async () => {
  vi.useFakeTimers();
  try {
    const answer = () =>
      new Response(
        JSON.stringify({ status: 'success', countryCode: 'US', region: 'TX' })
      );
    fetchGeo.mockRejectedValueOnce(new TypeError('Synthetic failure'));
    const ask = () => detectGeo(new Headers(), '8.8.8.8');
    expect(await Promise.all([ask(), ask()])).toEqual([{}, {}]);
    expect(await ask()).toEqual({});
    expect(fetchGeo).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(61_000);
    fetchGeo.mockResolvedValueOnce(answer());
    expect(await ask()).toMatchObject({ state: 'TX' });
    vi.advanceTimersByTime(3_600_000);
    expect(await ask()).toMatchObject({ state: 'TX' });
    expect(fetchGeo).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
