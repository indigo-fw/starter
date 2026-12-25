import {
  type MigrationObservation,
  beginMigrationObservation,
  installMigrationObserver,
  migrationObserverSymbolName,
} from '../migration-observer';
import { expect, it } from 'vitest';

it('is off by default and leaves the global slot absent', () => {
  expect(
    Object.hasOwn(globalThis, Symbol.for(migrationObserverSymbolName))
  ).toBe(false);
  expect(beginMigrationObservation('history.target.read')).toBeUndefined();
  expect(
    Object.hasOwn(globalThis, Symbol.for(migrationObserverSymbolName))
  ).toBe(false);
});

it('emits immutable bounded metadata and exactly one matched leave event', () => {
  const events: Readonly<MigrationObservation>[] = [];
  const dispose = installMigrationObserver((event) => {
    expect(Object.isFrozen(event)).toBe(true);
    expect(Reflect.set(event, 'label', 'changed')).toBe(false);
    events.push(event);
  });
  try {
    const end = beginMigrationObservation('history.target.read');
    expect(end).toBeTypeOf('function');
    end?.();
    end?.();
    expect(events).toHaveLength(2);
    expect(events[0]?.kind).toBe('enter');
    expect(events[1]?.kind).toBe('leave');
    expect(events[0]?.span).toMatch(
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
    );
    expect(events[1]?.span).toBe(events[0]?.span);
    expect(Object.keys(events[0] ?? {}).sort()).toEqual([
      'kind',
      'label',
      'span',
    ]);
  } finally {
    dispose();
  }
});

it('preserves sync results, promise identity and the original failure with throwing receivers', async () => {
  const dispose = installMigrationObserver(() => {
    throw new Error('Receiver failure');
  });
  const failure = new Error('Original operation failure');
  function observe<T>(run: () => T) {
    const end = beginMigrationObservation('history.plan');
    try {
      return run();
    } finally {
      end?.();
    }
  }
  try {
    const value = { id: 'unchanged' };
    expect(observe(() => value)).toBe(value);
    const promise = Promise.resolve(value);
    expect(observe(() => promise)).toBe(promise);
    await expect(promise).resolves.toBe(value);
    let caught: unknown;
    try {
      observe(() => {
        throw failure;
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
  } finally {
    dispose();
  }
});

it('does not dispatch recursive spans and contains accidental async receiver rejection', async () => {
  let count = 0;
  const dispose = installMigrationObserver(() => {
    count++;
    expect(beginMigrationObservation('recursive')).toBeUndefined();
    return Promise.reject(new Error('Async receiver failure'));
  });
  try {
    const end = beginMigrationObservation('history.review');
    end?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(count).toBe(2);
  } finally {
    dispose();
  }
});

it('refuses a second owner and prevents stale spans/disposers from reaching a replacement', () => {
  const events: Readonly<MigrationObservation>[] = [];
  const receiver = (event: Readonly<MigrationObservation>) => {
    events.push(event);
  };
  const old = installMigrationObserver(receiver);
  const end = beginMigrationObservation('history.old');
  expect(() => installMigrationObserver(receiver)).toThrow('already owned');
  old();
  const current = installMigrationObserver(receiver);
  try {
    old();
    end?.();
    const next = beginMigrationObservation('history.current');
    next?.();
    expect(events.map((event) => event.label)).toEqual([
      'history.old',
      'history.current',
      'history.current',
    ]);
  } finally {
    current();
  }
});

it('ignores invalid labels without capturing them', () => {
  const events: Readonly<MigrationObservation>[] = [];
  const dispose = installMigrationObserver((event) => events.push(event));
  try {
    for (const label of [
      '',
      'x'.repeat(65),
      'user@example.test',
      'SQL SELECT',
      '/private/path',
      'Upper',
    ])
      expect(beginMigrationObservation(label)).toBeUndefined();
    expect(events).toHaveLength(0);
  } finally {
    dispose();
  }
});

it('never invokes an unexpected global accessor or overwrites its owner', () => {
  const key = Symbol.for(migrationObserverSymbolName);
  let reads = 0;
  Object.defineProperty(globalThis, key, {
    configurable: true,
    get: () => {
      reads++;
      throw new Error('Accessor failure');
    },
  });
  try {
    expect(beginMigrationObservation('history.read')).toBeUndefined();
    expect(() => installMigrationObserver(() => undefined)).toThrow(
      'already owned'
    );
    expect(reads).toBe(0);
  } finally {
    Reflect.deleteProperty(globalThis, key);
  }
});
