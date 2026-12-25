import { randomInt } from 'node:crypto';
import { createServer } from 'node:net';

export interface PreviewPortListener {
  once(event: 'error', handler: (error: unknown) => void): void;
  off(event: 'error', handler: (error: unknown) => void): void;
  listen(
    options: { port: number; host: string; ipv6Only: boolean },
    ready: () => void
  ): void;
  close(done: (error?: Error) => void): void;
  unref(): void;
}
export interface PreviewPortAdapter {
  open(): PreviewPortListener;
  next(): number;
}
const defaults: PreviewPortAdapter = {
  open: () => createServer((socket) => socket.destroy()),
  next: () => randomInt(12000, 20000),
};

export class PreviewPortAllocationCleanupError extends AggregateError {}

/** An allocation failure may own a first listener even though no complete pair was returned. */
export async function releaseLocalPreviewPorts(
  lease: { release(): Promise<void> } | undefined,
  allocationError: unknown
) {
  if (lease) await lease.release();
  if (allocationError instanceof PreviewPortAllocationCleanupError)
    throw allocationError;
}

/** Hold both listener slots through the build, below default OS ephemeral ranges used by fixture database connections. */
export async function reserveLocalPreviewPorts(
  adapter: PreviewPortAdapter = defaults
) {
  async function one() {
    for (let attempt = 0; attempt < 64; attempt++) {
      const port = adapter.next();
      if (!Number.isInteger(port) || port < 12000 || port >= 20000)
        throw new Error(
          'Preview listener must use its bounded non-ephemeral range'
        );
      const listener = adapter.open();
      const acquired = await new Promise<boolean>((accept, reject) => {
        const error = (value: unknown) => {
          const code =
            value && typeof value === 'object' && 'code' in value
              ? value.code
              : undefined;
          if (code === 'EADDRINUSE' || code === 'EACCES') accept(false);
          else reject(value);
        };
        listener.once('error', error);
        listener.listen({ port, host: '127.0.0.1', ipv6Only: false }, () => {
          listener.off('error', error);
          listener.unref();
          accept(true);
        });
      });
      if (!acquired) continue;
      let closing: Promise<void> | undefined;
      return {
        port,
        release() {
          closing ??= new Promise<void>((accept, reject) =>
            listener.close((error) => (error ? reject(error) : accept()))
          );
          return closing;
        },
      };
    }
    throw new Error('No bounded local preview listener is available');
  }
  const http = await one();
  try {
    const websocket = await one();
    let closing: Promise<void> | undefined;
    return {
      httpPort: http.port,
      websocketPort: websocket.port,
      release() {
        closing ??= (async () => {
          const results = await Promise.allSettled([
            http.release(),
            websocket.release(),
          ]);
          const failures = results.flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : []
          );
          if (failures.length)
            throw new AggregateError(
              failures,
              'Owned preview port release failed'
            );
        })();
        return closing;
      },
    };
  } catch (error) {
    try {
      await http.release();
    } catch (cleanup) {
      throw new PreviewPortAllocationCleanupError(
        [error, cleanup],
        'Preview port allocation and cleanup failed'
      );
    }
    throw error;
  }
}
