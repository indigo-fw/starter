import type { Command } from './service';

import { createLogger } from '@/core/lib/infra/logger';

export type Notice = (
  userId: string,
  event: Command['action'] | 'remember'
) => Promise<void>;
const log = createLogger('mfa');

// The mutation is already committed and the response may contain the only copy of recovery codes.
export async function notifyAfterCommit(
  notify: Notice,
  ...args: Parameters<Notice>
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      notify(...args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Notice timeout')), 3000);
      }),
    ]);
  } catch {
    log.error('Could not confirm account security notice', { event: args[1] });
  } finally {
    clearTimeout(timer);
  }
}
