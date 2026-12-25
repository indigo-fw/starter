import { shouldRedirectAuthError } from '../auth-error';
import { expect, it } from 'vitest';

const unauthorized = { data: { code: 'UNAUTHORIZED' } };
it('retains the default sign-in redirect for unhandled authentication failures', () => {
  expect(shouldRedirectAuthError(unauthorized)).toBe(true);
  expect(shouldRedirectAuthError(unauthorized, {})).toBe(true);
  expect(
    shouldRedirectAuthError(unauthorized, { handlesAuthError: false })
  ).toBe(true);
});
it('does not race the caller that explicitly owns authentication-error handling', () => {
  expect(
    shouldRedirectAuthError(unauthorized, { handlesAuthError: true })
  ).toBe(false);
});
it('requires the exact boolean opt-in', () => {
  expect(
    shouldRedirectAuthError(unauthorized, { handlesAuthError: 'true' })
  ).toBe(true);
});
it.each([
  null,
  undefined,
  {},
  { data: null },
  { data: 'UNAUTHORIZED' },
  { data: { code: 'FORBIDDEN' } },
  { data: { code: 'INTERNAL_SERVER_ERROR' } },
])('does not turn another failure into a sign-in redirect: %j', (error) => {
  expect(shouldRedirectAuthError(error)).toBe(false);
});
