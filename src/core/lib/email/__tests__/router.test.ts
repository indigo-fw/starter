import { bulkMailReady, mailOrder, routeEmail } from '../router';
import { PermanentEmailError, sendSmtp } from '../transport';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  smtp: vi.fn(),
  keys: new Map<string, number>(),
}));
vi.mock('../transport', async (original) => ({
  ...(await original<typeof import('../transport')>()),
  getTransport: () => ({}),
  sendSmtp: state.smtp,
}));
vi.mock('../../infra/redis', () => ({
  getRequestRedis: () => ({
    exists: async (key: string) => (state.keys.has(key) ? 1 : 0),
    set: async (key: string, _value: string, _ex: string, seconds: number) =>
      void state.keys.set(key, seconds),
  }),
}));
const request = vi.fn<typeof fetch>();
const mail = { to: 'member@example.test', subject: 'S', html: '<p>H</p>' };
const answer = (status: number) =>
  Promise.resolve(new Response('member@example.test', { status }));

beforeEach(() => {
  vi.stubGlobal('fetch', request);
  vi.stubEnv('EMAIL_BREVO_FALLBACK_ENABLED', 'true');
  vi.stubEnv('BREVO_API_KEY', 'synthetic');
  vi.stubEnv('BREVO_FROM_EMAIL', 'from@example.test');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  state.keys.clear();
});

it('uses SMTP first, falls back to Brevo and leaves the failed provider alone for a while', async () => {
  vi.mocked(sendSmtp).mockRejectedValueOnce(
    Object.assign(new Error('down'), { code: 'ECONNECTION' })
  );
  request.mockImplementation(() => answer(201));
  await routeEmail(mail);
  expect(request).toHaveBeenCalledTimes(1);
  expect(state.keys).toEqual(new Map([['email:smtp:breaker', 900]]));
  await routeEmail(mail);
  expect(sendSmtp).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(2);
});

it('never moves bulk mail to SMTP unless the owner allowed it', async () => {
  request.mockImplementation(() => answer(429));
  await expect(routeEmail({ ...mail, bulk: true })).rejects.toThrow('HTTP 429');
  expect(sendSmtp).not.toHaveBeenCalled();
  state.keys.clear();
  vi.stubEnv('EMAIL_BULK_SPILL_TO_SMTP', 'true');
  await routeEmail({ ...mail, bulk: true });
  expect(sendSmtp).toHaveBeenCalledTimes(1);
});

it('does not repeat a refused recipient and does not pause the provider for it', async () => {
  request.mockImplementation(() => answer(400));
  const failure = await routeEmail({ ...mail, bulk: true }).catch((e) => e);
  expect(failure).toBeInstanceOf(PermanentEmailError);
  expect(String(failure.message)).not.toContain('member@');
  expect(state.keys.size).toBe(0);
  vi.mocked(sendSmtp).mockRejectedValueOnce(new PermanentEmailError('550'));
  request.mockClear();
  await expect(routeEmail(mail)).rejects.toBeInstanceOf(PermanentEmailError);
  expect(request).not.toHaveBeenCalled();
});

it('treats a wrong key and an empty quota as a state of the provider', async () => {
  for (const status of [401, 402, 403, 500]) {
    state.keys.clear();
    request.mockImplementation(() => answer(status));
    const failure = await routeEmail({ ...mail, bulk: true }).catch((e) => e);
    expect(failure).not.toBeInstanceOf(PermanentEmailError);
    expect(state.keys.has('email:brevo:breaker')).toBe(true);
  }
});

it('keeps an installation without Brevo on SMTP but gives its campaigns no provider', async () => {
  vi.stubEnv('EMAIL_BREVO_FALLBACK_ENABLED', 'false');
  expect(mailOrder(true)).toEqual(['smtp']);
  expect(bulkMailReady()).toBe(false);
  await routeEmail({ ...mail, bulk: true });
  expect(sendSmtp).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
});
