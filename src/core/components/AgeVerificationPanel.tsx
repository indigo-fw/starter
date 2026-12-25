'use client';

import { useState } from 'react';

import { trpc } from '@/lib/trpc/client';

/** Matches AGE_VERIFICATION_STATUS_REFRESH_MS, which the server's status poll budget allows. */
export const STATUS_REFRESH_MS = 10_000;

/**
 * Every visible string, translated by the server page (getServerTranslations)
 * because public client translations do not read the catalogue.
 * `tooManyAttempts` contains `{time}`, replaced with the local retry time.
 */
export interface AgeVerificationLabels {
  title: string;
  unavailable: string;
  verified: string;
  intro: string;
  tooManyAttempts: string;
  continue: string;
  start: string;
  outcomes: Record<'success' | 'processing' | 'failed' | 'error', string>;
}

export const DEFAULT_AGE_VERIFICATION_LABELS: AgeVerificationLabels = {
  title: 'Age verification',
  unavailable: 'Age verification is not available right now.',
  verified: 'Your age is verified.',
  intro:
    'Some content needs a quick age check with our verification partner. You will return here afterwards.',
  tooManyAttempts: 'Too many attempts. You can try again after {time}.',
  continue: 'Continue verification',
  start: 'Verify my age',
  outcomes: {
    success: 'Your age is verified.',
    processing: 'Your verification is still being checked.',
    failed: 'Verification did not succeed.',
    error: 'Verification could not be completed. Please try again.',
  },
};

/**
 * Starts or resumes hosted age verification and shows the current state.
 * `outcome` is the ?status= value the callback redirect adds.
 */
export function AgeVerificationPanel({
  outcome,
  labels = DEFAULT_AGE_VERIFICATION_LABELS,
}: {
  outcome?: string;
  labels?: AgeVerificationLabels;
}) {
  const [navigating, setNavigating] = useState(false);
  const status = trpc.ageVerification.status.useQuery(undefined, {
    refetchInterval: (query) =>
      query.state.data?.open ? STATUS_REFRESH_MS : false,
  });
  const start = trpc.ageVerification.start.useMutation({
    onSuccess: ({ url }) => {
      setNavigating(true);
      window.location.assign(url);
    },
  });
  const data = status.data;
  const providerLevel = data?.providers[0]?.level ?? 0;
  const verified = !!data && providerLevel > 0 && data.level >= providerLevel;
  // A verified account already says so; repeating the callback outcome adds nothing.
  const message =
    outcome &&
    outcome in labels.outcomes &&
    !(verified && outcome === 'success')
      ? labels.outcomes[outcome as keyof AgeVerificationLabels['outcomes']]
      : undefined;
  return (
    <section className="space-y-4" aria-live="polite">
      <h1 className="text-2xl font-bold">{labels.title}</h1>
      {message && <p role="status">{message}</p>}
      {status.error && <p role="alert">{status.error.message}</p>}
      {data && !data.providers.length && <p>{labels.unavailable}</p>}
      {verified && <p>{labels.verified}</p>}
      {data && !verified && data.providers.length > 0 && (
        <>
          <p>{labels.intro}</p>
          {!data.canRetry && data.retryAvailableAt && (
            <p role="alert">
              {labels.tooManyAttempts.replace(
                '{time}',
                new Date(data.retryAvailableAt).toLocaleString()
              )}
            </p>
          )}
          {start.error && <p role="alert">{start.error.message}</p>}
          <button
            type="button"
            className="btn btn-primary min-h-11"
            disabled={start.isPending || navigating || !data.canRetry}
            onClick={() => start.mutate()}
          >
            {data.open ? labels.continue : labels.start}
          </button>
        </>
      )}
    </section>
  );
}
