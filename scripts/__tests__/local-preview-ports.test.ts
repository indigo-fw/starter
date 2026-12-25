import {
  PreviewPortAllocationCleanupError,
  type PreviewPortListener,
  releaseLocalPreviewPorts,
  reserveLocalPreviewPorts,
} from '../indigo/local-preview-ports';
import { expect, it, vi } from 'vitest';

it('keeps cleanup unconfirmed when the first slot cannot close after a failed second allocation', async () => {
  const f = fixture([null, 'EFAIL']),
    outcome = reserveLocalPreviewPorts(f.adapter).then(
      () => undefined,
      (error: unknown) => error
    );
  await vi.waitFor(() => expect(f.closed).toEqual([0]));
  f.released[0]?.(new Error('close unconfirmed'));
  const failure = await outcome;
  expect(failure).toBeInstanceOf(PreviewPortAllocationCleanupError);
  await expect(releaseLocalPreviewPorts(undefined, failure)).rejects.toBe(
    failure
  );
});
it('does not invent an owned slot for an ordinary allocation refusal', async () => {
  await expect(
    releaseLocalPreviewPorts(undefined, new Error('No available candidate'))
  ).resolves.toBeUndefined();
});

function fixture(
  outcomes: Array<string | null>,
  candidates: number[] = [12001, 12002, 12003]
) {
  const closed: number[] = [],
    released: Array<(error?: Error) => void> = [],
    opened: number[] = [],
    unreferenced: number[] = [];
  return {
    closed,
    released,
    opened,
    unreferenced,
    adapter: {
      next: () => candidates.shift() ?? 12004,
      open: () => {
        let errorHandler: ((error: unknown) => void) | undefined,
          index = -1;
        const listener: PreviewPortListener = {
          once(_event, handler) {
            errorHandler = handler;
          },
          off() {
            errorHandler = undefined;
          },
          listen(options, ready) {
            index = opened.length;
            opened.push(options.port);
            expect(options.host).toBe('127.0.0.1');
            expect(options.ipv6Only).toBe(false);
            const outcome = outcomes.shift() ?? null;
            if (outcome)
              errorHandler?.(
                Object.assign(new Error(outcome), { code: outcome })
              );
            else ready();
          },
          close(done) {
            closed.push(index);
            released.push(done);
          },
          unref() {
            unreferenced.push(index);
          },
        };
        return listener;
      },
    },
  };
}
it('holds two distinct slots until explicit release and waits for both close acknowledgements', async () => {
  const f = fixture([null, null]),
    lease = await reserveLocalPreviewPorts(f.adapter);
  expect([lease.httpPort, lease.websocketPort]).toEqual([12001, 12002]);
  expect(f.closed).toEqual([]);
  expect(f.unreferenced).toEqual([0, 1]);
  let complete = false;
  const closing = lease.release().then(() => {
    complete = true;
  });
  expect(f.closed).toEqual([0, 1]);
  f.released[0]?.();
  await Promise.resolve();
  expect(complete).toBe(false);
  f.released[1]?.();
  await closing;
  expect(complete).toBe(true);
  await lease.release();
  expect(f.closed).toEqual([0, 1]);
});
it('skips occupied or excluded ports without stopping their listeners', async () => {
  const f = fixture(
      ['EADDRINUSE', 'EACCES', null, null],
      [12001, 12002, 12003, 12004]
    ),
    lease = await reserveLocalPreviewPorts(f.adapter);
  expect([lease.httpPort, lease.websocketPort]).toEqual([12003, 12004]);
  const closing = lease.release();
  for (const done of f.released) done();
  await closing;
  expect(f.closed).toEqual([2, 3]);
});
it('releases the first slot if acquiring the second fails', async () => {
  const f = fixture([null, 'EFAIL']);
  const pending = reserveLocalPreviewPorts(f.adapter);
  await vi.waitFor(() => expect(f.closed).toEqual([0]));
  f.released[0]?.();
  await expect(pending).rejects.toMatchObject({ code: 'EFAIL' });
});
it('attempts both closes and retains a release error instead of reporting success', async () => {
  const f = fixture([null, null]),
    lease = await reserveLocalPreviewPorts(f.adapter),
    closing = lease.release();
  expect(f.closed).toEqual([0, 1]);
  f.released[0]?.(new Error('blocked close'));
  f.released[1]?.();
  await expect(closing).rejects.toThrow('Owned preview port release failed');
});
it('bounds unavailable-port retries without touching occupied listeners', async () => {
  const f = fixture(Array.from({ length: 64 }, () => 'EADDRINUSE'));
  await expect(reserveLocalPreviewPorts(f.adapter)).rejects.toThrow(
    'No bounded local preview listener'
  );
  expect(f.opened).toHaveLength(64);
  expect(f.closed).toEqual([]);
});
it('refuses ephemeral or invalid ports before opening a listener', async () => {
  for (const candidate of [0, 11999, 20000, 63416, NaN, 12000.5]) {
    const f = fixture([null], [candidate]);
    await expect(reserveLocalPreviewPorts(f.adapter)).rejects.toThrow(
      'bounded non-ephemeral'
    );
    expect(f.opened).toEqual([]);
  }
});
