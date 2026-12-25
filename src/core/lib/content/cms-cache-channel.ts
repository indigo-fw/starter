import type Redis from 'ioredis';

// Pub/sub does not replay changes from a disconnected interval. A new
// subscription acknowledgement is the first safe point for local cache fills.
export function cmsCacheChannel(channel: string, invalidate: () => void) {
  let publisher: Redis | null = null;
  let init: Promise<void> | undefined;
  let publishing = false;
  let dirty = false;

  // Invalidation is idempotent. During an outage keep at most one queued
  // command and one follow-up, independent of the subscriber's readiness.
  function flush() {
    if (!publisher || publishing || !dirty) return;
    const client = publisher;
    dirty = false;
    publishing = true;
    void (async () => {
      try {
        await client.publish(channel, '1');
      } catch {
        /* The next ready event retries the current invalidation. */ dirty = true;
        return;
      } finally {
        publishing = false;
      }
      flush();
    })();
  }
  let writable = !process.env.REDIS_URL;
  let generation = 0;
  let connected: Promise<void> | undefined;
  async function connect() {
    try {
      const { getPublisher, getSubscriber } =
        await import('@/core/lib/infra/redis');
      publisher = getPublisher();
      publisher?.on?.('ready', flush);
      flush();
      const sub = getSubscriber();
      if (!sub) return;
      const reset = () => {
        generation++;
        connected = undefined;
        writable = false;
        invalidate();
      };
      const subscribe = () => {
        if (connected) return connected;
        const epoch = generation;
        writable = false;
        connected = Promise.resolve()
          .then(async () => {
            await sub.subscribe(channel);
            if (epoch !== generation) return;
            invalidate();
            writable = true;
          })
          .catch(() => {
            if (epoch === generation) reset();
          });
        return connected;
      };
      sub.on('message', (received: string) => {
        if (received === channel) invalidate();
      });
      sub.on('close', reset);
      sub.on('ready', () => {
        void subscribe();
      });
      await subscribe();
    } catch {
      // Keep the database path available if the Redis client cannot start.
    }
  }
  const start = () => (init ??= connect());
  return {
    start,
    writable: () => writable,
    broadcast() {
      invalidate();
      dirty = true;
      void start();
      flush();
    },
  };
}
