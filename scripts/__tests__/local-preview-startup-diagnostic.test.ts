// @vitest-environment node
import { readPreviewStartupDiagnostic } from '../indigo/local-preview-startup-diagnostic';
import { afterEach, expect, it, vi } from 'vitest';

const processState = { pid: 123, exitCode: null, signalCode: null };
afterEach(() => vi.useRealTimers());

it('captures bounded wait metadata only for the current disposable database', async () => {
  const row = {
    pid: 42,
    state: 'idle in transaction',
    wait_event_type: 'Client',
    wait_event: 'ClientRead',
    blockers: [17],
    query_hash: 'a'.repeat(32),
    query: 'SECRET SQL BODY',
    password: 'SECRET PASSWORD',
  };
  let statement = '';
  const result = await readPreviewStartupDiagnostic(async (sql) => {
    statement = sql;
    return [row];
  }, processState);
  expect(statement).toContain('datname=current_database()');
  expect(statement).toContain('md5(query) AS query_hash');
  expect(statement).toContain('LIMIT 32');
  expect(result.state).toBe('captured');
  expect(result.connections).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain('SECRET');
  expect(result.process).toEqual(processState);
});
it('does not persist a query failure or replace the original startup failure', async () => {
  const result = await readPreviewStartupDiagnostic(() => {
    throw new Error('SECRET CONNECTION DETAILS');
  }, processState);
  expect(result).toEqual({
    state: 'unavailable',
    process: processState,
    connections: [],
  });
});
it.each([
  { label: 'invalid row', rows: [{ pid: 'invalid' }] },
  {
    label: 'too many valid rows',
    rows: Array.from({ length: 33 }, () => ({
      pid: 42,
      state: 'active',
      wait_event_type: null,
      wait_event: null,
      blockers: [],
      query_hash: 'a'.repeat(32),
    })),
  },
  {
    label: 'invalid query hash',
    rows: [
      {
        pid: 42,
        state: 'active',
        wait_event_type: null,
        wait_event: null,
        blockers: [],
        query_hash: 'SECRET QUERY',
      },
    ],
  },
])('refuses $label without echoing it', async ({ rows }) => {
  const result = await readPreviewStartupDiagnostic(
    async () => rows,
    processState
  );
  expect(result.state).toBe('unavailable');
  expect(result.connections).toEqual([]);
});
it('limits diagnostic waiting to two seconds and clears its timer', async () => {
  vi.useFakeTimers();
  const result = readPreviewStartupDiagnostic(
    () => new Promise(() => {}),
    processState
  );
  await vi.advanceTimersByTimeAsync(2000);
  expect(await result).toEqual({
    state: 'timeout',
    process: processState,
    connections: [],
  });
  expect(vi.getTimerCount()).toBe(0);
});
it('clears the deadline after immediate success', async () => {
  vi.useFakeTimers();
  expect(
    (await readPreviewStartupDiagnostic(async () => [], processState)).state
  ).toBe('captured');
  expect(vi.getTimerCount()).toBe(0);
});

it('does not copy unrelated process fields into diagnostics', async () => {
  const extended = { ...processState, credential: 'SECRET PROCESS VALUE' };
  const result = await readPreviewStartupDiagnostic(async () => [], extended);
  expect(result.process).toEqual(processState);
  expect(JSON.stringify(result)).not.toContain('SECRET');
});
