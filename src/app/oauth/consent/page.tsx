import { AgentConsentForm } from './AgentConsentForm';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { publicAuthRoutes } from '@/config/routes';
import { siteConfig } from '@/config/site';
import { slots, withElements } from '@/core/lib/i18n/elements';
import { localePath } from '@/core/lib/i18n/locale';
import { getLocale } from '@/core/lib/i18n/locale-server';
import { readConsentRequest } from '@/core/lib/mcp/oauth-consent';
import { requestBrand } from '@/core/lib/seo/metadata-site';
import { auth } from '@/lib/auth';
import { DEFAULT_LOCALE, LOCALES } from '@/lib/constants';
import { getServerTranslations } from '@/lib/translations-server';

import '@/components/public/auth.css';

// Outside the public layout, like the security page: no trackers may see the code in the address.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

type Query = Record<string, string | string[] | undefined>;

/** Asks the member whether an application may act for the account. See `oauth-guard.ts`. */
export default async function AgentConsentPage({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const query = await searchParams;
  const requestHeaders = await headers();
  const session = await auth.api.getSession({ headers: requestHeaders });
  const code = query.consent_code;

  // The way back from the sign-in page: the original request starts again, now with a session.
  if (!code && typeof query.client_id === 'string') {
    const original = new URLSearchParams();
    for (const [key, value] of Object.entries(query))
      if (typeof value === 'string') original.set(key, value);
    if (session?.user) redirect(`/api/auth/mcp/authorize?${original}`);
    redirect(
      `${publicAuthRoutes.login}?${new URLSearchParams({
        callbackUrl: `/oauth/consent?${original}`,
      })}`
    );
  }

  // An application always opens the address without a language.
  const language = LOCALES.find((locale) => locale === session?.user.lang);
  if (
    language &&
    typeof code === 'string' &&
    language !== DEFAULT_LOCALE &&
    (await getLocale()) === DEFAULT_LOCALE
  )
    redirect(
      `${localePath('/oauth/consent', language)}?${new URLSearchParams({ consent_code: code })}`
    );

  const __ = await getServerTranslations();
  const { name: brand } = await requestBrand(siteConfig);
  const request =
    session?.user && typeof code === 'string'
      ? await readConsentRequest(code, session.user.id)
      : null;

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-col justify-center px-5 py-10">
      <h1 className="auth-title">
        {__('Allow an application to use your account?')}
      </h1>
      {request && session ? (
        <div className="space-y-4">
          <p className="break-words">
            {withElements(
              __(
                '{application} wants to use your {brand} account {email}.',
                slots('application', 'brand', 'email')
              ),
              {
                application: <strong key="application">{request.name}</strong>,
                brand: brand,
                email: <strong key="email">{session.user.email}</strong>,
              }
            )}
          </p>
          <p>
            {__(
              'It can do everything you can do here: read your messages and pictures, write in your name and spend your balance.'
            )}
          </p>
          <p className="text-sm break-words text-(--text-secondary)">
            {__(
              'The application chose its name itself and nobody has checked it. Your answer goes to: {destination}',
              { destination: request.destination }
            )}
          </p>
          <p className="text-sm text-(--text-secondary)">
            {__(
              'Continue only if you have just connected this application yourself. A new password ends its access.'
            )}
          </p>
          <AgentConsentForm code={request.code} state={request.state} />
        </div>
      ) : (
        <p role="alert">
          {query.refused === '1'
            ? __(
                'The security rules of this account do not allow access by applications.'
              )
            : __('This request has expired. Start again in your application.')}
        </p>
      )}
    </main>
  );
}
