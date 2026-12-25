import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { AsyncLocalStorage } from 'node:async_hooks';

import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';

type Effect = () => Promise<void>;
const key = Symbol.for('indigo.auth.transaction-effects');
const holder = globalThis as typeof globalThis & {
  [key]?: AsyncLocalStorage<Effect[]>;
};
const pending = (holder[key] ??= new AsyncLocalStorage<Effect[]>());
const transactionKey = Symbol.for('indigo.auth.borrowed-transaction');
const transactions = globalThis as typeof globalThis & {
  [transactionKey]?: AsyncLocalStorage<DrizzleDBOrTx>;
};
const activeTransaction = (transactions[transactionKey] ??=
  new AsyncLocalStorage<DrizzleDBOrTx>());

/** Only for trusted integrations running inside the Better Auth adapter transaction. */
export function requireAuthTransaction(): DrizzleDBOrTx {
  const tx = activeTransaction.getStore();
  if (!tx || '$client' in tx)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Authentication requires its database transaction',
    });
  return tx;
}

/** Trusted native creation stamps use the same database clock that enforces the immutable lifecycle. */
export async function readAuthTransactionTimestamp(): Promise<number> {
  const tx = requireAuthTransaction();
  const [row] = await tx.execute<{ at: number }>(
    sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::double precision AS at LIMIT 1`
  );
  if (
    !row ||
    typeof row.at !== 'number' ||
    !Number.isSafeInteger(row.at) ||
    row.at < 0
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Authentication database time is unavailable',
    });
  return row.at;
}

/** Better Auth's server-only admin creation runs outside an adapter transaction; existing transactions never fall back to another connection. */
export async function readAuthCreationTimestamp(
  database: DrizzleDB
): Promise<number> {
  if (activeTransaction.getStore()) return readAuthTransactionTimestamp();
  const [row] = await database.execute<{ at: number }>(
    sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::double precision AS at LIMIT 1`
  );
  if (
    !row ||
    typeof row.at !== 'number' ||
    !Number.isSafeInteger(row.at) ||
    row.at < 0
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Authentication database time is unavailable',
    });
  return row.at;
}

/** Auth email work cannot borrow another connection, send before commit or survive a failed signup. */
export async function afterAuthCommit(effect: Effect): Promise<void> {
  const effects = pending.getStore();
  if (!effects) return effect();
  if (effects.length >= 8)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Too many authentication effects',
    });
  effects.push(effect);
}

/** Preserve the normal adapter surface, wrapping only real transaction execution. Effects are awaited after commit. */
export function authDatabaseWithEffects(database: DrizzleDB): DrizzleDB {
  async function transaction<T>(
    run: (tx: DrizzleDBOrTx) => Promise<T>,
    config?: Parameters<DrizzleDB['transaction']>[1]
  ): Promise<T> {
    const effects: Effect[] = [];
    try {
      const value = await database.transaction(
        (tx) =>
          activeTransaction.run(tx, () => pending.run(effects, () => run(tx))),
        config
      );
      for (const effect of effects) await effect();
      return value;
    } finally {
      effects.length = 0;
    }
  }
  return new Proxy(database, {
    get(target, property) {
      if (property === 'transaction') return transaction;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
