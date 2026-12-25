import {
  type PurchaseGtagReader,
  readPurchaseGtagSession,
} from '../lib/gtag-session';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.useRealTimers());

it('reads only client/session IDs from the specified already initialized stream', async () => {
  const tag = vi.fn<PurchaseGtagReader>((_command, _id, field, callback) => {
    callback(field === 'client_id' ? '123.456' : 1794355200);
    callback('ignored duplicate callback');
  });
  expect(
    await readPurchaseGtagSession(
      'G-TEST123',
      new AbortController().signal,
      () => tag
    )
  ).toEqual({ clientId: '123.456', sessionId: '1794355200' });
  expect(tag.mock.calls.map((args) => args.slice(0, 3))).toEqual([
    ['get', 'G-TEST123', 'client_id'],
    ['get', 'G-TEST123', 'session_id'],
  ]);
});
it('does not load a missing tag or manufacture missing/invalid identifiers', async () => {
  expect(
    await readPurchaseGtagSession(
      'G-TEST123',
      new AbortController().signal,
      () => undefined
    )
  ).toBeNull();
  const tag: PurchaseGtagReader = (_command, _id, _field, callback) =>
    callback('invalid');
  expect(
    await readPurchaseGtagSession(
      'G-TEST123',
      new AbortController().signal,
      () => tag
    )
  ).toBeNull();
});
it('times out missing callbacks and removes its timer', async () => {
  vi.useFakeTimers();
  const result = readPurchaseGtagSession(
    'G-TEST123',
    new AbortController().signal,
    () => () => {}
  );
  await vi.advanceTimersByTimeAsync(750);
  expect(await result).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
it('aborts without waiting for the tag and ignores subsequent callbacks', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const tag = vi.fn<PurchaseGtagReader>();
  const result = readPurchaseGtagSession(
    'G-TEST123',
    controller.signal,
    () => tag
  );
  controller.abort();
  for (const call of tag.mock.calls) call[3]('123.456');
  expect(await result).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
