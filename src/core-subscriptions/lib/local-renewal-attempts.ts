import { z } from 'zod';

const hour = 3600000;
export const retryLimitMs = 23 * 24 * hour;
export const normalLapseMs = 6 * hour;
export const renewalFailure = z
  .object({
    reference: z.string().uuid().toLowerCase(),
    subscriptionId: z.string().uuid(),
    decisionId: z.string().uuid(),
    previousAttemptId: z.string().uuid().toLowerCase().nullable(),
    reason: z.enum(['outage', 'permanent', 'soft', 'revoked']),
    preferredHourUTC: z.number().int().min(0).max(23),
  })
  .strict();

// Only confirmed failures belong here. Unknown outcomes require reconciliation.
export function planLocalRetry(
  now: Date,
  periodEnd: Date,
  failures: number,
  reason: z.infer<typeof renewalFailure>['reason'],
  preferredHourUTC: number
) {
  const outage = reason === 'outage';
  const next = failures + (outage ? 0 : 1);
  const cutoff = periodEnd.getTime() + retryLimitMs;
  const stopped = { failures: next, retryAt: null, grace: null };
  if (reason === 'revoked' || next >= 4 || now.getTime() >= cutoff)
    return stopped;
  let retryAt: Date;
  if (outage) retryAt = new Date(now.getTime() + 4 * hour);
  else {
    // A fourth counted failure is terminal. Calendar days match the issuer schedule.
    const days = (reason === 'soft' ? [1, 3, 7] : [1, 3, 5])[next - 1];
    if (days === undefined) return stopped;
    retryAt = new Date(now.getTime() + days * 24 * hour);
    retryAt.setUTCHours(preferredHourUTC, 0, 0, 0);
  }
  if (retryAt.getTime() >= cutoff) return stopped;
  return {
    failures: next,
    retryAt,
    grace:
      next >= 3
        ? null
        : new Date(Math.min(cutoff, retryAt.getTime() + normalLapseMs)),
  };
}

export type RetryRecord = {
  id: string;
  failures: number;
  retry_at: string | null;
};
export function retryWindow(
  end: Date,
  now: Date,
  retry: RetryRecord | undefined
) {
  const opens = retry ? Date.parse(retry.retry_at ?? '') : end.getTime();
  const closes = Math.min(opens + 24 * hour, end.getTime() + retryLimitMs);
  return Number.isFinite(opens) &&
    opens >= end.getTime() &&
    now.getTime() >= opens &&
    now.getTime() < closes
    ? opens
    : null;
}
