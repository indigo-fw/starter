import { NextResponse } from 'next/server';
import { z } from 'zod';

import { finishCardChallenge } from '@/core-payments/lib/inovio/card-payment';
import { cardPagePath } from '@/core-payments/providers/inovio-provider';
import { createLogger } from '@/core/lib/infra/logger';
import { getServerAppUrl } from '@/lib/app-url-runtime';

const logger = createLogger('inovio-return');

function back(paymentId?: string) {
  return NextResponse.redirect(
    new URL(
      paymentId ? cardPagePath + paymentId : '/account/billing',
      getServerAppUrl()
    ),
    { status: 303 }
  );
}

/**
 * The customer's bank posts the 3-D Secure result here. The post comes from
 * another site, so it has no session: the payment ID and the single capture
 * claim protect it, and the page it leads to checks the buyer.
 */
export async function POST(request: Request) {
  const form = await request.formData().catch(() => null);
  const id = z.uuid().safeParse(form?.get('MD') ?? form?.get('md'));
  if (!id.success) return back();
  const result = form?.get('PaRes') ?? form?.get('pares');
  try {
    await finishCardChallenge(
      id.data,
      typeof result === 'string' ? result.slice(0, 100_000) : ''
    );
  } catch (error) {
    logger.error('Bank confirmation could not be finished', {
      transactionId: id.data,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
  return back(id.data);
}

/** Some banks send a plain redirect. Nothing is captured without their result. */
export function GET(request: Request) {
  const id = z.uuid().safeParse(new URL(request.url).searchParams.get('MD'));
  return back(id.data);
}
