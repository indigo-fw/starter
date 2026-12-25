import {
  afterAuthCommit,
  authDatabaseWithEffects,
  readAuthCreationTimestamp,
  readAuthTransactionTimestamp,
  requireAuthTransaction,
} from '../auth/transaction-effects';
import { expect, it, vi } from 'vitest';

import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';

function fixture() {
  const events: string[] = [],
    tx = {} as DrizzleDBOrTx;
  const database = {
    transaction: async <T>(run: (client: DrizzleDBOrTx) => Promise<T>) => {
      const value = await run(tx);
      events.push('commit');
      return value;
    },
  } as unknown as DrizzleDB;
  return { events, tx, database: authDatabaseWithEffects(database) };
}
it('awaits effects after the real transaction callback finishes and preserves its result', async () => {
  const f = fixture();
  const result = await f.database.transaction(async (tx) => {
    expect(tx).toBe(f.tx);
    await afterAuthCommit(async () => {
      f.events.push('email');
    });
    expect(f.events).toEqual([]);
    return 42;
  });
  expect(result).toBe(42);
  expect(f.events).toEqual(['commit', 'email']);
});
it('discards queued effects after rollback', async () => {
  const f = fixture(),
    effect = vi.fn(async () => {});
  await expect(
    f.database.transaction(async () => {
      await afterAuthCommit(effect);
      throw new Error('Synthetic rollback');
    })
  ).rejects.toThrow('Synthetic rollback');
  expect(f.events).toEqual([]);
  expect(effect).not.toHaveBeenCalled();
});
it('propagates delivery failure after commit without reporting a database rollback', async () => {
  const f = fixture();
  await expect(
    f.database.transaction(async () => {
      await afterAuthCommit(async () => {
        throw new Error('Synthetic mail failure');
      });
    })
  ).rejects.toThrow('Synthetic mail failure');
  expect(f.events).toEqual(['commit']);
});
it('keeps nontransactional auth email behavior and separates concurrent transactions', async () => {
  const immediate = vi.fn(async () => {});
  await afterAuthCommit(immediate);
  expect(immediate).toHaveBeenCalledTimes(1);
  const a = fixture(),
    b = fixture();
  await Promise.all(
    [a, b].map((f) =>
      f.database.transaction(async () => {
        await afterAuthCommit(async () => {
          f.events.push('own-email');
        });
        await Promise.resolve();
      })
    )
  );
  expect(a.events).toEqual(['commit', 'own-email']);
  expect(b.events).toEqual(['commit', 'own-email']);
});
it('bounds pending effects and discards them when the bound refuses the transaction', async () => {
  const f = fixture(),
    effect = vi.fn(async () => {});
  await expect(
    f.database.transaction(async () => {
      for (let i = 0; i < 9; i += 1) await afterAuthCommit(effect);
    })
  ).rejects.toThrow('Too many authentication effects');
  expect(effect).not.toHaveBeenCalled();
  expect(f.events).toEqual([]);
});

it('takes native creation time only from the current borrowed database transaction', async () => {
  const execute = vi.fn(async () => [{ at: 123456789 }]);
  const tx = { execute } as unknown as DrizzleDBOrTx;
  const database = authDatabaseWithEffects({
    transaction: async <T>(run: (client: DrizzleDBOrTx) => Promise<T>) =>
      run(tx),
  } as unknown as DrizzleDB);
  await expect(readAuthTransactionTimestamp()).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  await database.transaction(async () => {
    expect(await readAuthTransactionTimestamp()).toBe(123456789);
  });
  await expect(readAuthTransactionTimestamp()).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(execute).toHaveBeenCalledTimes(1);
});
it('refuses missing database clock evidence and does not substitute application time', async () => {
  const tx = { execute: vi.fn(async () => []) } as unknown as DrizzleDBOrTx;
  const database = authDatabaseWithEffects({
    transaction: async <T>(run: (client: DrizzleDBOrTx) => Promise<T>) =>
      run(tx),
  } as unknown as DrizzleDB);
  await expect(
    database.transaction(() => readAuthTransactionTimestamp())
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

it('preserves explicit nontransactional admin creation while never falling back from an active transaction', async () => {
  const rootRead = vi.fn(async () => [{ at: 100 }]);
  const tx = {
    execute: vi.fn(async () => [{ at: 200 }]),
  } as unknown as DrizzleDBOrTx;
  const root = {
    execute: rootRead,
    transaction: async <T>(run: (client: DrizzleDBOrTx) => Promise<T>) =>
      run(tx),
  } as unknown as DrizzleDB;
  expect(await readAuthCreationTimestamp(root)).toBe(100);
  await authDatabaseWithEffects(root).transaction(async () => {
    expect(await readAuthCreationTimestamp(root)).toBe(200);
  });
  expect(rootRead).toHaveBeenCalledTimes(1);
});

it('exposes only the active adapter transaction inside its callback', async () => {
  const f = fixture();
  expect(() => requireAuthTransaction()).toThrow();
  await f.database.transaction(async (tx) => {
    expect(requireAuthTransaction()).toBe(tx);
  });
  expect(() => requireAuthTransaction()).toThrow();
});
