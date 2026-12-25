import { headers } from 'next/headers';

import { publicAuthRoutes } from '@/config/routes';
import { AgeVerificationPanel } from '@/core/components/AgeVerificationPanel';
import { redirect } from '@/i18n/navigation';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';
import { getActiveSession } from '@/server/lib/active-session';

const OUTCOMES = new Set(['success', 'processing', 'failed', 'error']);

export default async function AgeVerificationPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const session = await getActiveSession(await headers());
  if (!session?.user) {
    redirect({ href: publicAuthRoutes.login, locale: await getLocale() });
    return null;
  }
  const { status } = await searchParams;
  const __ = await getServerTranslations();
  // Translated here: the client panel's public translations skip the catalogue.
  const labels = {
    title: __('Age verification'),
    unavailable: __('Age verification is not available right now.'),
    verified: __('Your age is verified.'),
    intro: __(
      'Some content needs a quick age check with our verification partner. You will return here afterwards.'
    ),
    tooManyAttempts: __('Too many attempts. You can try again after {time}.', {
      time: '{time}',
    }),
    continue: __('Continue verification'),
    start: __('Verify my age'),
    outcomes: {
      success: __('Your age is verified.'),
      processing: __('Your verification is still being checked.'),
      failed: __('Verification did not succeed.'),
      error: __('Verification could not be completed. Please try again.'),
    },
  };
  return (
    <div className="app-container max-w-md py-16">
      <AgeVerificationPanel
        outcome={status && OUTCOMES.has(status) ? status : undefined}
        labels={labels}
      />
    </div>
  );
}
