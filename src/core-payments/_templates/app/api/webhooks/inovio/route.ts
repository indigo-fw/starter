import { inovioPostbackSecret } from '@/core-payments/lib/inovio/config';
import {
  handleInovioPostback,
  isPostbackTest,
} from '@/core-payments/lib/inovio/postback';
import { verifyInovioPostback } from '@/core-payments/lib/inovio/signature';
import { sendStaffAlert } from '@/core/lib/email/staff-alert';
import { createLogger } from '@/core/lib/infra/logger';

const logger = createLogger('inovio-webhook');
const MAX_BYTES = 256 * 1024;

// Inovio reads the body, not the status: "100" is done, anything else is sent again.
const reply = (body: string, status: number) =>
  new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
  });

/**
 * Signatures are only required with
 * INOVIO_POSTBACK_REQUIRE_SIGNATURE=true and a known secret. Until then the log says
 * whether real calls are signed, so the owner can see when it is safe to require them.
 */
export async function POST(request: Request) {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BYTES)
    return reply('ERROR', 413);
  const raw = await request.text();
  if (raw.length > MAX_BYTES) return reply('ERROR', 413);
  const secret = inovioPostbackSecret();
  const signed = verifyInovioPostback(raw, request.headers, secret);
  if (isPostbackTest(raw))
    return secret && !signed
      ? reply('Signature verification failed', 400)
      : reply('100', 200);
  logger.info('Inovio postback received', { signed });
  if (
    !signed &&
    secret &&
    process.env.INOVIO_POSTBACK_REQUIRE_SIGNATURE?.trim() === 'true'
  ) {
    logger.error('Inovio postback has no valid signature');
    await sendStaffAlert(
      'inovio-webhook',
      new Error('Inovio postback has no valid signature'),
      null,
      { kind: 'unverified' }
    );
    return reply('100', 200);
  }
  try {
    await handleInovioPostback(raw, signed);
    return reply('100', 200);
  } catch (error) {
    logger.error('Inovio postback failed', {
      error: error instanceof Error ? error.message : 'unknown',
    });
    await sendStaffAlert('inovio-webhook', error, null, {
      kind: 'money-event',
    });
    return reply('ERROR', 500);
  }
}
