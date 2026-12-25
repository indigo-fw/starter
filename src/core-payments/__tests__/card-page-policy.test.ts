import { cardPagePolicy } from '../lib/inovio/card-page-policy';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

it('opens the card page to the gateway and no analytics', () => {
  const policy = cardPagePolicy('/buy-checkout/card/some-id', 'abc');
  expect(policy).toContain("connect-src 'self' https://api.inoviopay.com");
  expect(policy).toContain("form-action 'self' https:");
  expect(policy).toContain('report-uri /api/security/checkout-csp');
  expect(policy).not.toMatch(/google|unsafe-eval/);
});
it('leaves every other page alone', () => {
  for (const path of [undefined, '/', '/buy-checkout', '/account/billing'])
    expect(cardPagePolicy(path, 'abc')).toBeNull();
});
it('never lets a setting add another outside address', () => {
  vi.stubEnv('INOVIO_API_BASE', 'https://other.invalid');
  expect(cardPagePolicy('/buy-checkout/card/x', 'abc')).not.toContain('other');
});
