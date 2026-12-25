import { NextResponse } from 'next/server';

import {
  ageVerificationConfig,
  handleAgeVerificationCallback,
} from '@/core/lib/access/age-verification';
import { getServerAppUrl } from '@/lib/app-url-runtime';

/**
 * Provider redirect after a hosted verification session. Unauthenticated by
 * design: the handler trusts only the provider's own result, never this request.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;
  const outcome = /^[a-z][a-z0-9-]{1,39}$/.test(provider)
    ? await handleAgeVerificationCallback(
        provider,
        new URL(request.url).searchParams
      )
    : 'error';
  const target = new URL(ageVerificationConfig().resultPath, getServerAppUrl());
  // A throttled callback goes back to the status page, which re-polls the
  // provider; any other outcome is shown as is.
  if (outcome !== 'throttled') target.searchParams.set('status', outcome);
  return NextResponse.redirect(target, { status: 303 });
}
