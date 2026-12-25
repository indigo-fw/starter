import { nativeUserLifecycleFields } from '../auth/user-lifecycle';
import { expect, it } from 'vitest';

it('records actual registration independently of user creation and produces a unique event', () => {
  const now = Date.parse('2026-10-30T12:00:00Z');
  const first = nativeUserLifecycleFields(false, now);
  expect(first).toMatchObject({
    identityOrigin: 'native',
    isAnonymous: false,
    registeredAt: new Date(now),
  });
  expect(first.registrationId).toMatch(/^[0-9a-f-]{36}$/);
  expect(first.registrationId).not.toBe(
    nativeUserLifecycleFields(false, now).registrationId
  );
  expect(nativeUserLifecycleFields(true, now)).toEqual({
    identityOrigin: 'native',
    isAnonymous: true,
    registeredAt: null,
    registrationId: null,
  });
});
it.each([-1, NaN, Infinity, 8640000000000001])(
  'rejects an invalid trusted creation timestamp %s',
  (now) => {
    expect(() => nativeUserLifecycleFields(false, now)).toThrow(
      'reconciliation'
    );
  }
);
