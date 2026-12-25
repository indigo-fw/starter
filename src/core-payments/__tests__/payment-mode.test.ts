import {
  isTestAddress,
  isTestPayment,
  nowPaymentsConfig,
  nowPaymentsConfigured,
  paymentMark,
  paymentMode,
  paymentNotice,
  paymentRefusal,
} from '../lib/payment-mode';
import { expect, it } from 'vitest';

const shop = { BETTER_AUTH_URL: 'https://shop.example' };
const live = { ...shop, PAYMENTS_MODE: 'live', IS_PRIMARY_BILLER: 'true' };

it.each([
  'http://localhost:3030',
  'http://127.0.0.1:3030',
  'http://192.168.1.20',
  'https://staging.shop.example',
  'https://app-staging2.shop.example',
  'https://shop.test',
  'https://dev.shop.example',
  '',
])('takes %s for a test address', (address) => {
  expect(isTestAddress(address)).toBe(true);
});
it.each([
  'https://shop.example',
  'https://www.shop.example',
  // Only whole words count.
  'https://latest.shop.example',
  'https://devon.example',
])('takes %s for a real address', (address) => {
  expect(isTestAddress(address)).toBe(false);
});

it('is in test mode unless live is written down', () => {
  expect(paymentMode({ ...shop, NODE_ENV: 'production' })).toBe('test');
  expect(paymentRefusal(shop)).toBeNull();
  expect(paymentNotice(shop)).toEqual({ kind: 'test', reason: null });
  expect(isTestPayment(paymentMark(shop))).toBe(true);
  expect(paymentMode(live)).toBe('live');
  expect(paymentRefusal(live)).toBeNull();
  expect(paymentNotice(live)).toBeNull();
  expect(isTestPayment(paymentMark(live))).toBe(false);
  expect(isTestPayment(null)).toBe(false);
});

it.each<[string, Record<string, string>, string]>([
  ['an unknown mode', { ...shop, PAYMENTS_MODE: 'on' }, 'PAYMENTS_MODE'],
  [
    'live without the biller',
    { ...live, IS_PRIMARY_BILLER: '' },
    'IS_PRIMARY_BILLER',
  ],
  ['live with mock providers', { ...live, MOCK_AI: 'true' }, 'MOCK_AI'],
  [
    'live on staging',
    { ...live, BETTER_AUTH_URL: 'https://staging.shop.example' },
    'staging',
  ],
  [
    'live card credentials on staging',
    { BETTER_AUTH_URL: 'https://staging.shop.example', INOVIO_PASSWORD: 'v' },
    'INOVIO_PASSWORD',
  ],
  [
    'live crypto credentials with mock providers',
    { ...shop, MOCK_AI: 'true', NOWPAYMENTS_API_KEY: 'v' },
    'NOWPAYMENTS_API_KEY',
  ],
  [
    'a live Stripe key in test mode',
    { ...shop, STRIPE_SECRET_KEY: 'sk_live_v' },
    'STRIPE_SECRET_KEY',
  ],
])('refuses %s and names the setting, not its value', (_case, env, name) => {
  const reason = paymentRefusal(env);
  expect(reason).toContain(name);
  expect(reason).not.toMatch(/sk_live_v|: v\b/);
  expect(paymentNotice(env)?.kind).toBe('refused');
});

it('tells customers of the real shop no internals', () => {
  expect(paymentNotice({ ...live, IS_PRIMARY_BILLER: '' })).toEqual({
    kind: 'refused',
    reason: null,
  });
});

it('keeps the crypto sandbox and the real account apart', () => {
  const both = {
    NOWPAYMENTS_API_KEY: 'real',
    NOWPAYMENTS_IPN_SECRET: 'real',
    NOWPAYMENTS_TEST_API_KEY: 'sandbox',
    NOWPAYMENTS_TEST_IPN_SECRET: 'sandbox',
  };
  expect(nowPaymentsConfig({ ...shop, ...both })).toEqual({
    apiBase: 'https://api-sandbox.nowpayments.io',
    apiKey: 'sandbox',
    ipnSecret: 'sandbox',
  });
  expect(nowPaymentsConfig({ ...live, ...both })).toEqual({
    apiBase: 'https://api.nowpayments.io',
    apiKey: 'real',
    ipnSecret: 'real',
  });
  expect(nowPaymentsConfigured({ ...shop, NOWPAYMENTS_API_KEY: 'real' })).toBe(
    false
  );
});
