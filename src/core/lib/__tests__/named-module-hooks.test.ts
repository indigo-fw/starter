import {
  clearHooks,
  registerHook,
  runGuard,
  runHook,
} from '../module/module-hooks';
import { TRPCError } from '@trpc/server';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  clearHooks();
  vi.resetModules();
});
it('shares named registrations across separately loaded module graphs', async () => {
  const handler = vi.fn();
  registerHook('user.export', handler, { id: 'synthetic.export' });
  vi.resetModules();
  const other = await import('../module/module-hooks');
  await other.runGuard('user.export', 'synthetic', {});
  expect(handler).toHaveBeenCalledTimes(1);
  other.clearHooks();
  await runGuard('user.export', 'synthetic', {});
  expect(handler).toHaveBeenCalledTimes(1);
});
it('replaces one identity without duplicate effects and an old disposer cannot remove its replacement', async () => {
  const old = vi.fn(),
    next = vi.fn();
  const disposeOld = registerHook('user.export', old, {
    id: 'synthetic.export',
  });
  const disposeNext = registerHook('user.export', next, {
    id: 'synthetic.export',
  });
  disposeOld();
  await runGuard('user.export', 'synthetic', {});
  expect(old).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  disposeNext();
  await runGuard('user.export', 'synthetic', {});
  expect(next).toHaveBeenCalledTimes(1);
});
it('propagates named guard failures and isolates ordinary hook failures', async () => {
  const second = vi.fn();
  registerHook(
    'user.anonymize',
    () => {
      throw new Error('blocked');
    },
    { id: 'synthetic.first' }
  );
  registerHook('user.anonymize', second, { id: 'synthetic.second' });
  await expect(runGuard('user.anonymize', 'synthetic')).rejects.toThrow(
    'blocked'
  );
  expect(second).not.toHaveBeenCalled();
  await expect(runHook('user.anonymize', 'synthetic')).resolves.toBeUndefined();
  expect(second).toHaveBeenCalledTimes(1);
});
it('caps named registration growth but allows replacing and disposing at the limit', () => {
  for (let i = 0; i < 256; i++)
    registerHook('user.export', () => {}, { id: 'synthetic.' + i });
  expect(() =>
    registerHook('user.export', () => {}, { id: 'synthetic.overflow' })
  ).toThrow('limit');
  const dispose = registerHook('user.export', () => {}, { id: 'synthetic.0' });
  dispose();
  expect(() =>
    registerHook('user.export', () => {}, { id: 'synthetic.replacement' })
  ).not.toThrow();
});
it('rejects unbounded registration IDs and disposes anonymous handlers locally', async () => {
  expect(() =>
    registerHook('user.export', () => {}, { id: 'x'.repeat(129) })
  ).toThrow('registration ID');
  const fn = vi.fn();
  const dispose = registerHook('user.export', fn);
  dispose();
  await runGuard('user.export', 'synthetic', {});
  expect(fn).not.toHaveBeenCalled();
});

it('preserves validated typed failures across module graphs without exposing arbitrary errors', async () => {
  const foreign = Object.assign(new Error('Synthetic guard refusal'), {
    name: 'TRPCError',
    code: 'PRECONDITION_FAILED',
  });
  const dispose = registerHook(
    'user.anonymize',
    () => {
      throw foreign;
    },
    { id: 'synthetic.foreign' }
  );
  const failure = await runGuard('user.anonymize', 'synthetic').catch(
    (error: unknown) => error
  );
  expect(failure).toBeInstanceOf(TRPCError);
  expect(failure).toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'Synthetic guard refusal',
    cause: foreign,
  });
  dispose();
  const invalid = Object.assign(new Error('Synthetic unknown error'), {
    name: 'TRPCError',
    code: 'NOT_A_CODE',
  });
  registerHook(
    'user.anonymize',
    () => {
      throw invalid;
    },
    { id: 'synthetic.invalid' }
  );
  await expect(runGuard('user.anonymize', 'synthetic')).rejects.toBe(invalid);
});
