import { apiHeaders, checkRateLimit, validateApiKey } from './api-auth';
import { NextResponse } from 'next/server';

import { withSiteScope } from '@/core/lib/site/route-scope';

/**
 * Wraps an API v1 route handler with auth validation, rate limiting, and error handling.
 * Eliminates boilerplate duplicated across all v1 routes.
 *
 * `checkRateLimit` and `validateApiKey` both return Promise<boolean>.
 * The handler receives the parsed URL and returns any value, which is
 * JSON-serialised with standard `apiHeaders()`.
 */
export async function withApiRoute(
  request: Request,
  handler: (url: URL) => Promise<unknown | Response>
): Promise<Response> {
  return withSiteScope(request, async () => {
    try {
      if (!(await validateApiKey(request))) {
        return NextResponse.json(
          { error: 'Invalid or missing API key' },
          { status: 401, headers: apiHeaders() }
        );
      }

      if (!(await checkRateLimit(request))) {
        return NextResponse.json(
          { error: 'Rate limit exceeded' },
          { status: 429, headers: apiHeaders() }
        );
      }

      const url = new URL(request.url);
      const result = await handler(url);
      // If the handler already returned a Response (e.g. a 404), pass it through
      // directly rather than double-serialising it.
      if (result instanceof Response) return result;
      return NextResponse.json(result, { headers: apiHeaders() });
    } catch {
      return NextResponse.json(
        { error: 'Internal server error' },
        { status: 500, headers: apiHeaders() }
      );
    }
  });
}

/**
 * Parses `page` and `pageSize` from URL search params with safe bounds.
 * `page` is clamped to >= 1. `pageSize` is clamped to [1, 100].
 */
export function parseApiPagination(
  url: URL,
  defaultPageSize = 20
): { page: number; pageSize: number; offset: number } {
  const positive = (key: string, fallback: number) => {
    const raw = url.searchParams.get(key);
    if (!raw || !/^\d+$/.test(raw)) return fallback;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? Math.max(1, value) : fallback;
  };
  const pageSize = Math.min(100, positive('pageSize', defaultPageSize));
  const requested = positive('page', 1);
  const page = Number.isSafeInteger((requested - 1) * pageSize) ? requested : 1;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/**
 * Standard paginated API response shape. Matches the `{ data, meta }` envelope
 * used by all v1 list endpoints.
 */
export function paginatedApiResponse<T>(
  data: T[],
  meta: { total: number; page: number; pageSize: number }
) {
  return {
    data,
    meta: {
      ...meta,
      totalPages: Math.ceil(meta.total / meta.pageSize),
    },
  };
}
