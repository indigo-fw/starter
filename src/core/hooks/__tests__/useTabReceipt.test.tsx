import { useTabReceipt } from '../useTabReceipt';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
});
it('only stores random operation UUIDs and ignores invalid or incompatible values', () => {
  const key = 'receipt:' + crypto.randomUUID();
  sessionStorage.setItem(key, '00000000-0000-0000-0000-000000000000');
  const { result } = renderHook(() => useTabReceipt(key));
  expect(result.current.pending).toBeNull();
  expect(result.current.mark('private text')).toBe(false);
  const id = crypto.randomUUID();
  act(() => {
    expect(result.current.mark(id)).toBe(true);
  });
  expect(result.current.pending).toBe(id);
  expect(sessionStorage.getItem(key)).toBe(id);
  expect(result.current.mark(crypto.randomUUID())).toBe(false);
  act(() => result.current.clear(crypto.randomUUID()));
  expect(result.current.pending).toBe(id);
});
it.each(['denied', 'ignored'])(
  'keeps a completed request dismissed when removal is %s',
  (mode) => {
    const key = 'receipt:' + crypto.randomUUID(),
      id = crypto.randomUUID(),
      next = crypto.randomUUID();
    sessionStorage.setItem(key, id);
    const first = renderHook(() => useTabReceipt(key));
    const second = renderHook(() => useTabReceipt(key));
    const remove = vi
      .spyOn(Storage.prototype, 'removeItem')
      .mockImplementation(() => {
        if (mode === 'denied') throw new Error('read only');
      });
    act(() => first.result.current.clear(id));
    expect(first.result.current.pending).toBeNull();
    expect(second.result.current.pending).toBeNull();
    expect(sessionStorage.getItem(key)).toBe(id);
    const third = renderHook(() => useTabReceipt(key));
    expect(third.result.current.pending).toBeNull();
    act(() => {
      expect(third.result.current.mark(next)).toBe(true);
    });
    act(() => first.result.current.clear(id));
    expect(second.result.current.pending).toBe(next);
    expect(sessionStorage.getItem(key)).toBe(next);
    remove.mockRestore();
    act(() => second.result.current.clear(next));
    expect(first.result.current.pending).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
  }
);
it('leaves the mounted retry available when the tab cannot store changes', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  const { result } = renderHook(() => useTabReceipt('blocked'));
  expect(result.current.mark(crypto.randomUUID())).toBe(true);
  expect(result.current.pending).toBeNull();
});
