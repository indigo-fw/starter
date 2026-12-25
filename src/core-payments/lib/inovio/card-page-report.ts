import { cardPagePath } from './paths';
import { z } from 'zod';

import { getClientIp } from '@/core/lib/api/client-ip';
import { memoryRateLimit } from '@/core/lib/api/edge-rate-limit';
import { createLogger } from '@/core/lib/infra/logger';

const logger = createLogger('checkout-security');
const LIMIT = 16_384;
const cardPage = new RegExp(
  '^(?:/[a-z]{2}(?:-[a-z]{2,4})?)?' + cardPagePath,
  'i'
);
const reportSchema = z.object({
  'csp-report': z.object({
    'document-uri': z.string().max(4096),
    'effective-directive': z.string().regex(/^[a-z-]{1,40}$/),
    'blocked-uri': z.string().max(4096).optional(),
  }),
});

/** Counts the bytes that arrive, because a request may have no Content-Length. */
async function readReport(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const late = setTimeout(() => void reader.cancel().catch(() => {}), 2000);
  try {
    const decoder = new TextDecoder();
    let text = '';
    for (let size = 0; ;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode()) as unknown;
      size += value.byteLength;
      if (size > LIMIT) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    clearTimeout(late);
    void reader.cancel().catch(() => {});
  }
}

/**
 * A browser reports what the policy of the card page stopped. Anybody can send this, so it is
 * a hint for staff and no proof. Only the directive and the blocked origin are logged. The rest
 * may hold payment numbers or personal data.
 */
export async function receiveCardPageReport(
  request: Request
): Promise<Response> {
  const done = (status = 204) => new Response(null, { status });
  if (request.headers.get('sec-fetch-site') === 'cross-site') return done();
  if (
    !request.headers.get('content-type')?.startsWith('application/csp-report')
  )
    return done(415);
  if (
    !memoryRateLimit(
      'checkout-csp:' + getClientIp(request.headers),
      60_000,
      10
    ) ||
    !memoryRateLimit('checkout-csp', 60_000, 60)
  )
    return done();
  const parsed = reportSchema.safeParse(await readReport(request));
  if (!parsed.success) return done(400);
  const report = parsed.data['csp-report'];
  const page = URL.canParse(report['document-uri'])
    ? new URL(report['document-uri'])
    : null;
  if (
    page?.host !== request.headers.get('host') ||
    !cardPage.test(page.pathname)
  )
    return done(400);
  const blocked = report['blocked-uri'] ?? '';
  const origin = URL.canParse(blocked) ? new URL(blocked).origin : 'null';
  logger.warn('Browser CSP violation (untrusted report)', {
    directive: report['effective-directive'],
    blocked: ['inline', 'eval', 'self'].includes(blocked)
      ? blocked
      : origin === 'null'
        ? 'other'
        : origin.slice(0, 200),
  });
  return done();
}
