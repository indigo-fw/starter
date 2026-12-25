import { NextResponse } from 'next/server';

import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { setChannelEnabled } from '@/core/lib/email/channels';
import { verifyEmailToken } from '@/core/lib/email/email-token';
import { escapeHtml } from '@/core/lib/email/template';
import {
  readUnsubscribeToken,
  unsubscribeCopy,
} from '@/core/lib/email/unsubscribe-request';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';

const log = createLogger('unsubscribe');

export const dynamic = 'force-dynamic';

/**
 * One-click unsubscribe (RFC 8058) + the human-visible link.
 *
 * Deliberately unauthenticated: the recipient's mail provider POSTs this URL
 * from its own servers, with no cookies and nobody watching. Authority comes
 * from the HMAC token, which is scoped to one user and one channel - the worst
 * a leaked link can do is mute that channel.
 *
 * POST is what providers call and must act immediately. GET is the link in the
 * message body; it also acts, because a "click here to confirm" step is
 * exactly the friction that makes people press "report spam" instead.
 */
async function unsubscribe(
  request: Request
): Promise<{ ok: boolean; unavailable?: boolean }> {
  const token = await readUnsubscribeToken(request);
  if (!token) return { ok: false };

  let payload;
  try {
    payload = verifyEmailToken(token);
  } catch {
    log.error('Unsubscribe verification unavailable');
    return { ok: false, unavailable: true };
  }
  if (!payload) return { ok: false };

  try {
    const saved = await withUserWrite(db, payload.uid, async (tx) => {
      // Another account write may have delayed this request past expiry.
      if (payload.exp <= Date.now()) return false;
      await setChannelEnabled(payload.uid, payload.scope, false, tx);
      return true;
    });
    if (!saved) return { ok: false };
    log.info('Unsubscribed', { channel: payload.scope });
    return { ok: true };
  } catch {
    log.error('Failed to record unsubscribe', { channel: payload.scope });
    return { ok: false, unavailable: true };
  }
}

export async function POST(request: Request): Promise<Response> {
  const { ok, unavailable } = await unsubscribe(request);
  // Providers only read the status code.
  return new NextResponse(null, {
    status: unavailable ? 503 : ok ? 200 : 400,
    headers: {
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export async function GET(request: Request): Promise<Response> {
  const { ok, unavailable } = await unsubscribe(request);

  const status = unavailable ? 503 : ok ? 200 : 400;
  const { locale, title, body } = await unsubscribeCopy(request, status);

  // Self-contained page: an unsubscribe confirmation must render even when the
  // reader is signed out on a device that has never loaded the app.
  const html = `<!doctype html>
<html lang="${escapeHtml(locale)}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  body { font: 16px/1.6 system-ui, sans-serif; margin: 0; min-height: 100vh;
         display: grid; place-items: center; background: #f6f6f8; color: #1a1a22; padding: 1.5rem; }
  main { max-width: 32rem; background: #fff; padding: 2rem; border-radius: .75rem;
         box-shadow: 0 1px 3px rgb(0 0 0 / .08); }
  h1 { font-size: 1.25rem; margin: 0 0 .75rem; }
  p { margin: 0; color: #4a4a5a; }
  @media (prefers-color-scheme: dark) {
    body { background: #14141a; color: #e8e8ef; }
    main { background: #1d1d26; box-shadow: none; }
    p { color: #a9a9bb; }
  }
</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></main></body></html>`;

  return new NextResponse(html, {
    status,
    headers: {
      'Content-Language': locale,
      'X-Robots-Tag': 'noindex, nofollow',
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
