import { TRPCClientError } from '@trpc/client';

// An edge rejection precedes the JSONL envelope. Parsing it as a stream loses the status.
export async function fetchRpc(input: RequestInfo | URL, init?: RequestInit) {
  const response = await fetch(input, init);
  if (response.status === 429) {
    throw TRPCClientError.from(new Error('Too Many Requests'), {
      meta: { response },
    });
  }
  return response;
}

export function isRequestLimited(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const data = 'data' in error ? error.data : undefined;
  if (
    data &&
    typeof data === 'object' &&
    'code' in data &&
    data.code === 'TOO_MANY_REQUESTS'
  )
    return true;
  const meta = 'meta' in error ? error.meta : undefined;
  return (
    !!meta &&
    typeof meta === 'object' &&
    'response' in meta &&
    meta.response instanceof Response &&
    meta.response.status === 429
  );
}
