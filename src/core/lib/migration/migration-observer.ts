import { TRPCError } from '@trpc/server';
import { randomUUID } from 'node:crypto';

export const migrationObserverSymbolName = 'indigo.migration.observer.v1';
const slot = Symbol.for(migrationObserverSymbolName);
export interface MigrationObservation {
  readonly kind: 'enter' | 'leave';
  readonly label: string;
  readonly span: string;
}
export type MigrationObserver = (
  event: Readonly<MigrationObservation>
) => unknown;
let delivering = false;

function currentObserver(): MigrationObserver | undefined {
  if (!Object.hasOwn(globalThis, slot)) return undefined;
  const value: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    slot
  )?.value;
  return typeof value === 'function' ? (value as MigrationObserver) : undefined;
}

/** Trusted in-process diagnostics only. No configuration, provider, customer route or data capture is installed. */
export function installMigrationObserver(observer: MigrationObserver) {
  if (typeof observer !== 'function' || Object.hasOwn(globalThis, slot))
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Migration observer slot is already owned or unavailable',
    });
  // Each installation gets its own identity, even when a caller reuses a receiver.
  const owned: MigrationObserver = (event) => observer(event);
  try {
    Object.defineProperty(globalThis, slot, {
      value: owned,
      configurable: true,
      writable: false,
      enumerable: false,
    });
  } catch {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Migration observer slot is already owned or unavailable',
    });
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (currentObserver() === owned) Reflect.deleteProperty(globalThis, slot);
  };
}

function emit(observer: MigrationObserver, event: MigrationObservation) {
  delivering = true;
  try {
    const result = observer(Object.freeze(event));
    // Receivers should be synchronous; an accidental rejection cannot alter a migration.
    if (result instanceof Promise) void result.catch(() => undefined);
  } catch {
    // Diagnostics never replace the operation's result or original exception.
  } finally {
    delivering = false;
  }
}

/** Static metadata only. Pair with synchronous try/finally; this never wraps or awaits the operation. Disabled by default. */
export function beginMigrationObservation(
  label: string
): (() => void) | undefined {
  if (delivering) return undefined;
  const observer = currentObserver();
  if (
    !observer ||
    typeof label !== 'string' ||
    label.length > 64 ||
    !/^[a-z][a-z0-9.:-]*$/.test(label)
  )
    return undefined;
  let span: string;
  try {
    span = randomUUID();
  } catch {
    return undefined;
  }
  emit(observer, { kind: 'enter', label, span });
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    if (currentObserver() === observer)
      emit(observer, { kind: 'leave', label, span });
  };
}
