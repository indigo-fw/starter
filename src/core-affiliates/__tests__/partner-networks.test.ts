import {
  type PartnerEvent,
  binomNetwork,
  firstPromoterNetwork,
  tuneNetwork,
} from '../lib/partner-networks';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const event: PartnerEvent = {
  kind: 'sale',
  account: '77',
  click: 'token',
  reference: 'pay-1',
  amountCents: 1999,
  rebill: false,
  plan: 'gold',
  offerId: '1',
  country: 'us',
};
const request = vi.fn<typeof fetch>();
beforeEach(() => vi.stubGlobal('fetch', request));
afterEach(() => {
  request.mockReset();
  vi.unstubAllGlobals();
});
const reply = (body = '', status = 200) =>
  request.mockResolvedValueOnce(new Response(body, { status }));
const sentUrl = () => new URL(String(request.mock.calls.at(-1)?.[0]));

const tune = tuneNetwork({
  name: 'crakrevenue',
  baseUrl: 'https://network.invalid/',
  token: 'secret-token',
  offers: {
    '1': {
      type: 'sale',
      cents: 3000,
      countries: { codes: ['US'], cents: 4000 },
    },
    '2': { type: 'share', percent: 50 },
  },
});

it('sends the agreed commission instead of the price', async () => {
  for (const [change, amount] of [
    [{}, '40.00'],
    [{ country: 'sk' }, '30.00'],
    [{ country: null }, '30.00'],
    [{ offerId: '2', rebill: true }, '10.00'],
  ] as const) {
    reply('1');
    expect(await tune.send({ ...event, ...change })).toEqual({
      status: 'sent',
    });
    expect(sentUrl().searchParams.get('amount')).toBe(amount);
  }
});

it('never guesses a commission and pays a fixed offer once', async () => {
  expect(await tune.send({ ...event, offerId: '9' })).toMatchObject({
    status: 'failed',
    final: true,
  });
  expect(await tune.send({ ...event, offerId: null })).toMatchObject({
    status: 'failed',
  });
  expect(await tune.send({ ...event, rebill: true })).toMatchObject({
    status: 'skipped',
  });
  expect(request).not.toHaveBeenCalled();
});

it('reads refusals and repetitions from the text of a 200 answer', async () => {
  reply('Duplicate conversion');
  expect(await tune.send(event)).toEqual({ status: 'sent' });
  reply('ERROR: Invalid security token secret-token');
  const refused = await tune.send(event);
  expect(refused).toMatchObject({ status: 'failed', final: false });
  expect(JSON.stringify(refused)).not.toContain('secret-token');
});

it('repeats an outage but not a refused request', async () => {
  const first = firstPromoterNetwork({ apiKey: 'key', accountId: 'account' });
  reply('', 409);
  expect(await first.send(event)).toEqual({ status: 'sent' });
  reply('', 404);
  expect(await first.send(event)).toMatchObject({ final: true });
  reply('', 503);
  expect(await first.send(event)).toMatchObject({ final: false });
  request.mockRejectedValueOnce(new Error('https://x?token=secret'));
  expect(await first.send(event)).toEqual({
    status: 'failed',
    reason: 'No answer',
    final: false,
  });
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
    event_id: 'pay-1',
    amount: '1999',
    uid: '77',
    ref_id: 'token',
    plan: 'gold',
  });
});

it('tells the tracker the stage of a visit', async () => {
  const binom = binomNetwork({ postbackUrl: 'https://tracker.invalid/click' });
  for (const [kind, rebill, status] of [
    ['signup', false, 'lead'],
    ['verified', false, 'doi'],
    ['sale', false, 'sale'],
    ['sale', true, 'rebill'],
  ] as const) {
    reply();
    await binom.send({ ...event, kind, rebill });
    expect(sentUrl().searchParams.get('cnv_status')).toBe(status);
  }
  expect(await binom.send({ ...event, kind: 'refund' })).toMatchObject({
    status: 'skipped',
  });
});
