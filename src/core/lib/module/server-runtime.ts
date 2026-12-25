import { TRPCError } from '@trpc/server';

/** Worker-safe counterpart to Next's import marker. Keep server-only facades for request-rendered entry points. */
export function assertServerRuntime(): void {
  if (
    typeof window !== 'undefined' &&
    (typeof process === 'undefined' || !process.versions?.node)
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'This operation requires a server runtime',
    });
  }
}
