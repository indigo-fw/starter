// @vitest-environment node
import { signEmailToken } from '../email-token';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { GET, POST } from '@/app/api/email/unsubscribe/route';

// Source tests also run before installation has compiled local catalogues.
vi.mock('../../../../../locales/build/sk.json', () => ({
  default: {
    General: {
      'You have been unsubscribed': 'Odber bol zrušený',
      'Could not save your preference': 'Nastavenie sa nepodarilo uložiť',
      'This link is no longer valid': 'Tento odkaz už nie je platný',
      'This type of email is now turned off in your account@@@':
        'Tento typ e-mailov je teraz vo vašom účte vypnutý.',
      'Please try this link again later@@@': 'Skúste tento odkaz znova neskôr.',
      'This link may have expired@@@ Check your email preferences in account settings@@@':
        'Platnosť odkazu už mohla vypršať. Skontrolujte si predvoľby e-mailov v nastaveniach účtu.',
    },
  },
}));
vi.mock('../../../../../locales/build/de.json', () => ({
  default: {
    General: {
      'You have been unsubscribed': 'Du wurdest abgemeldet',
      'Could not save your preference':
        'Deine Einstellung konnte nicht gespeichert werden',
      'This link is no longer valid': 'Dieser Link ist nicht mehr gültig',
      'This type of email is now turned off in your account@@@':
        'Du erhältst für dieses Konto keine E-Mails dieser Art mehr.',
      'Please try this link again later@@@':
        'Versuche es später noch einmal über diesen Link.',
      'This link may have expired@@@ Check your email preferences in account settings@@@':
        'Dieser Link ist möglicherweise abgelaufen. Prüfe deine E-Mail-Einstellungen in deinem Konto.',
    },
  },
}));
vi.mock('../../../../../locales/build/fr.json', () => ({
  default: { General: {} },
}));
const calls = vi.hoisted(() => ({ save: vi.fn(), locked: vi.fn() }));
vi.mock('../channels', () => ({ setChannelEnabled: calls.save }));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/core/lib/analytics/user-write-fence', () => ({
  withUserWrite: async (
    _db: unknown,
    _uid: string,
    run: (tx: object) => Promise<unknown>
  ) => {
    calls.locked();
    return run({});
  },
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn() }),
}));
const uid = '11111111-2222-4333-8444-555555555555';
const url = 'https://example.invalid/api/email/unsubscribe';
let token: string;
beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'synthetic-test-secret-for-email-only');
  token = signEmailToken(uid, 'newsletter');
  calls.save.mockReset();
  calls.locked.mockReset();
});
afterEach(() => vi.unstubAllEnvs());
function post(query: string, form: string) {
  return POST(
    new Request(url + query, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
      body: form,
    })
  );
}
it.each(['query', 'body', 'both', 'oversized', 'oversized-control'])(
  'declines %s ambiguity or excess before writing',
  async (kind) => {
    const query =
      kind === 'query'
        ? '?token=' + token + '&token=other'
        : kind === 'both' || kind === 'oversized-control'
          ? '?token=' + token
          : '';
    const form =
      kind === 'body'
        ? 'token=' + token + '&token=other'
        : kind === 'both'
          ? 'token=other'
          : kind.startsWith('oversized')
            ? 'token=' + token + '&extra=' + 'a'.repeat(8192)
            : 'List-Unsubscribe=One-Click';
    expect((await post(query, form)).status).toBe(400);
    expect(calls.save).not.toHaveBeenCalled();
  }
);
it('accepts a provider control or a single form token and only the signed channel', async () => {
  for (const [query, body] of [
    ['?token=' + token, 'List-Unsubscribe=One-Click'],
    ['', 'token=' + token + '&scope=other'],
  ] as const) {
    const res = await post(query, body);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(calls.save.mock.calls.at(-1)?.slice(0, 3)).toEqual([
      uid,
      'newsletter',
      false,
    ]);
  }
  expect(calls.save).toHaveBeenCalledTimes(2);
});
it('does not disclose signed data in the confirmation and reports temporary storage failure', async () => {
  calls.save.mockRejectedValueOnce(new Error('synthetic unavailable'));
  const failed = await post('?token=' + token, 'List-Unsubscribe=One-Click');
  expect(failed.status).toBe(503);
  expect(await failed.text()).toBe('');
  const response = await GET(new Request(url + '?token=' + token));
  expect(response.status).toBe(200);
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  const html = await response.text();
  expect(html).not.toContain(token);
  expect(html).not.toContain(uid);
  expect(html).not.toContain('newsletter');
});

it.each([
  ['fr-FR', 400, 'en', 'This link is no longer valid'],
  ['de-AT, en;q=0.1', 200, 'de', 'Du wurdest abgemeldet'],
  [
    'es;q=0, de-CH;q=0.8, en;q=0.5',
    400,
    'de',
    'Dieser Link ist nicht mehr gültig',
  ],
  [
    'fr;q=0.6, de;q=0.8',
    503,
    'de',
    'Deine Einstellung konnte nicht gespeichert werden',
  ],
  ['unsupported, de;q=0', 400, 'en', 'This link is no longer valid'],
  ['bad-value, en;q=1.5, sk', 400, 'sk', 'Tento odkaz už nie je platný'],
] as const)(
  'shows a private browser result for %s',
  async (language, status, locale, title) => {
    if (status === 503) calls.save.mockRejectedValueOnce(Error('temporary'));
    const response = await GET(
      new Request(url + '?token=' + (status === 400 ? 'invalid' : token), {
        headers: { 'accept-language': language, 'x-locale': 'fr' },
      })
    );
    expect(response.status).toBe(status);
    expect(response.headers.get('content-language')).toBe(locale);
    const html = await response.text();
    expect(html).toContain('<html lang="' + locale + '">');
    expect(html).toContain(title);
    expect(html).not.toContain(token);
    expect(html).not.toContain(uid);
    expect(calls.save).toHaveBeenCalledTimes(status === 400 ? 0 : 1);
  }
);

it.each(['GET', 'POST'])(
  'rejects a token expiring as the %s acquires the write lock',
  async (method) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
    try {
      token = signEmailToken(uid, 'newsletter', 25);
      calls.locked.mockImplementationOnce(() => clock.mockReturnValue(100025));
      const response =
        method === 'POST'
          ? await post('?token=' + token, 'List-Unsubscribe=One-Click')
          : await GET(new Request(url + '?token=' + token));
      expect(calls.locked).toHaveBeenCalledOnce();
      expect(response.status).toBe(400);
      expect(calls.save).not.toHaveBeenCalled();
      const retry = await post('?token=' + token, '');
      expect(retry.status).toBe(400);
      expect(calls.locked).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  }
);

it('reports temporarily unavailable verification without writing or exposing the token', async () => {
  vi.stubEnv('BETTER_AUTH_SECRET', '');
  const response = await GET(new Request(url + '?token=' + token));
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(token);
  expect(calls.save).not.toHaveBeenCalled();
});
