import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import type {
  AgeVerificationProvider,
  ProviderResultStatus,
} from '@/core/lib/access/age-verification';
import { isTestAddress } from '@/core/lib/infra/test-address';

/**
 * Yoti age verification for registerAgeVerificationProvider. The deployment
 * passes the level a completed session grants and its age thresholds; neither
 * has a default, because both are legal policy.
 *
 * Credentials come from YOTI_API_TOKEN and YOTI_SDK_ID. MOCK_YOTI=true returns
 * synthetic sessions, and YOTI_BASE_URL points the real request code at a
 * stand-in. Both work only on a local or staging address, and the mock only
 * without real credentials. NODE_ENV does not decide: a staging server is a
 * production build too.
 */
export interface YotiProviderOptions {
  /** Verified level a completed session grants. */
  level: number;
  thresholds: {
    /** Facial age estimation, usually above the legal age as a safety margin. */
    estimation: number;
    /** Identity document. */
    document: number;
    /** Yoti digital identity. */
    digitalId: number;
  };
}
const thresholdSchema = z.number().int().min(13).max(99);
const optionsSchema = z.object({
  level: z.number().int().min(1).max(100),
  thresholds: z.object({
    estimation: thresholdSchema,
    document: thresholdSchema,
    digitalId: thresholdSchema,
  }),
});

const YOTI_ORIGIN = 'https://age.yoti.com';
const TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 256 * 1024;

function failure(message: string): TRPCError {
  return new TRPCError({ code: 'BAD_GATEWAY', message });
}

function credentials() {
  const apiToken = process.env.YOTI_API_TOKEN ?? '';
  const sdkId = process.env.YOTI_SDK_ID ?? '';
  return apiToken && sdkId ? { apiToken, sdkId } : null;
}

/** A missing or unreadable address may be the live site, so it counts as one. */
function testInstallation(): boolean {
  const address =
    process.env.BETTER_AUTH_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    '';
  return URL.canParse(address) && isTestAddress(address);
}

function yotiOrigin(): string {
  const override = process.env.YOTI_BASE_URL;
  if (!override) return YOTI_ORIGIN;
  if (!testInstallation())
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'YOTI_BASE_URL is allowed only on a local or staging address',
    });
  const url = URL.canParse(override) ? new URL(override) : null;
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'YOTI_BASE_URL must be a bare http(s) origin',
    });
  return url.origin;
}

function mockMode(): boolean {
  if (process.env.MOCK_YOTI !== 'true') return false;
  if (!testInstallation())
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'MOCK_YOTI is allowed only on a local or staging address',
    });
  if (credentials())
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'MOCK_YOTI cannot be combined with real Yoti credentials',
    });
  return true;
}

async function boundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) throw failure('Yoti response is too large');
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES) throw failure('Yoti response is too large');
  try {
    return JSON.parse(text);
  } catch {
    throw failure('Yoti response is not JSON');
  }
}

const STATUS: Record<string, ProviderResultStatus> = {
  CREATED: 'pending',
  PENDING: 'pending',
  ONGOING: 'in_progress',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'complete',
  COMPLETE: 'complete',
  EXPIRED: 'expired',
  FAILED: 'fail',
  FAIL: 'fail',
};

const checkSchema = z
  .object({
    type: z.string().max(80).optional(),
    report: z
      .object({
        recommendation: z
          .object({ value: z.string().max(40).optional() })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
const resultSchema = z
  .object({
    state: z.string().max(40).optional(),
    status: z.string().max(40).optional(),
    method: z.string().max(80).optional(),
    checks: z.array(checkSchema).max(50).optional(),
  })
  .passthrough();

/**
 * An approved check, or a completed flat
 * digital-ID result with a method, is a pass; a completion without one is a
 * failure. Age values and raw responses are not kept.
 */
export function interpretYotiResult(value: unknown): {
  status: ProviderResultStatus;
  method: string | null;
} {
  const data = resultSchema.parse(value);
  let status: ProviderResultStatus =
    STATUS[(data.state ?? data.status ?? 'PENDING').toUpperCase()] ?? 'pending';
  let method: string | null = null;
  if (status === 'complete' && data.method) method = data.method;
  if (!method)
    for (const check of data.checks ?? [])
      if (check.report?.recommendation?.value === 'APPROVE') {
        method = check.type ?? 'UNKNOWN';
        break;
      }
  if (method) status = 'complete';
  else if (status === 'complete') status = 'fail';
  return { status, method: method?.slice(0, 50) ?? null };
}

export function createYotiProvider(
  options: YotiProviderOptions
): AgeVerificationProvider {
  const { level, thresholds } = optionsSchema.parse(options);
  const provider: AgeVerificationProvider = {
    id: 'yoti',
    level,

    async createSession({ userId, attemptId, callbackUrl }) {
      if (mockMode()) {
        const sessionId = 'mock-yoti-' + attemptId;
        return {
          sessionId,
          sessionUrl: callbackUrl + '?sessionId=' + sessionId,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        };
      }
      const auth = credentials();
      if (!auth) throw failure('Yoti is not configured');
      const response = await fetch(yotiOrigin() + '/api/v1/sessions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + auth.apiToken,
          'Content-Type': 'application/json',
          'Yoti-SDK-Id': auth.sdkId,
        },
        body: JSON.stringify({
          type: 'OVER',
          ttl: 3600,
          age_estimation: {
            allowed: true,
            threshold: thresholds.estimation,
            level: 'PASSIVE',
            retry_limit: 3,
          },
          doc_scan: {
            allowed: true,
            threshold: thresholds.document,
            level: 'PASSIVE',
            authenticity: 'AUTO',
            retry_limit: 3,
          },
          digital_id: {
            allowed: true,
            threshold: thresholds.digitalId,
            age_estimation_allowed: true,
            age_estimation_threshold: thresholds.estimation,
            retry_limit: 3,
          },
          reference_id: userId,
          callback: { url: callbackUrl, auto: true },
          retry_enabled: true,
          resume_enabled: true,
          synchronous_checks: true,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok)
        throw failure('Yoti session creation failed: ' + response.status);
      const data = z
        .object({
          session_id: z.string().max(255).optional(),
          id: z.string().max(255).optional(),
          session_url: z.string().url().max(2048).optional(),
          expires_at: z.string().max(64).optional(),
        })
        .passthrough()
        .parse(await boundedJson(response));
      const sessionId = data.session_id ?? data.id;
      if (!sessionId) throw failure('Yoti response missing session_id');
      const expires = data.expires_at ? new Date(data.expires_at) : null;
      return {
        sessionId,
        sessionUrl: data.session_url ?? provider.resumeUrl(sessionId),
        expiresAt: expires && !Number.isNaN(expires.getTime()) ? expires : null,
      };
    },

    async getResult(sessionId) {
      if (mockMode()) return { status: 'complete', method: 'AGE_ESTIMATION' };
      const auth = credentials();
      if (!auth) throw failure('Yoti is not configured');
      const headers = {
        Authorization: 'Bearer ' + auth.apiToken,
        'Yoti-SDK-Id': auth.sdkId,
      };
      const id = encodeURIComponent(sessionId);
      const api = yotiOrigin() + '/api/v1';
      let response = await fetch(api + '/sessions/' + id + '/result', {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 404 || response.status === 410)
        response = await fetch(api + '/sessions/' + id, {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      if (response.status === 404 || response.status === 410)
        return { status: 'expired', method: null };
      if (!response.ok) throw failure('Yoti result failed: ' + response.status);
      return interpretYotiResult(await boundedJson(response));
    },

    resumeUrl(sessionId) {
      const auth = credentials();
      const query = new URLSearchParams({
        sessionId,
        sdkId: auth?.sdkId ?? '',
      });
      return yotiOrigin() + '?' + query.toString();
    },
  };
  return provider;
}
