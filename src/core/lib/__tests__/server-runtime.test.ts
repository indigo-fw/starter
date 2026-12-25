// @vitest-environment node
import { assertServerRuntime } from '../module/server-runtime';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());
it('allows the native server runtime', () => {
  expect(() => assertServerRuntime()).not.toThrow();
});
it('allows DOM-backed tests only when a native Node runtime is present', () => {
  vi.stubGlobal('window', {});
  expect(() => assertServerRuntime()).not.toThrow();
});
it.each([undefined, { versions: {} }, { env: {}, browser: true }])(
  'refuses a real browser or process shim',
  (shim) => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('process', shim);
    let error: unknown;
    try {
      assertServerRuntime();
    } catch (caught) {
      error = caught;
    } finally {
      vi.unstubAllGlobals();
    }
    expect(error).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'This operation requires a server runtime',
    });
  }
);
