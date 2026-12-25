import { RegisterForm } from './RegisterForm';
import type { Metadata } from 'next';

import { siteConfig } from '@/config/site';
import { configuredSocialProviders } from '@/core/lib/auth/social-availability';
import { requestBrand } from '@/core/lib/seo/metadata-site';
import { getServerTranslations } from '@/lib/translations-server';

export async function generateMetadata(): Promise<Metadata> {
  const brand = await requestBrand(siteConfig);
  const __ = await getServerTranslations();
  return {
    title: `${__('Create Account')} | ${brand.name}`,
    description: __('Create a new account'),
    robots: { index: false, follow: true },
  };
}

export default async function RegisterPage() {
  const __ = await getServerTranslations();
  const registrationEnabled =
    process.env.NEXT_PUBLIC_REGISTRATION_ENABLED !== 'false';

  if (!registrationEnabled) {
    return (
      <main className="app-container max-w-md py-16 text-center">
        <h1 className="mb-4 text-3xl font-bold">{__('Registration Closed')}</h1>
        <p className="text-(--text-secondary)">
          {__(
            'Registration is currently not available. Please contact us for access.'
          )}
        </p>
      </main>
    );
  }

  return (
    <main className="app-container max-w-md py-16">
      <div className="mb-8 text-center">
        <h1 className="text-3xl font-bold">{__('Create Account')}</h1>
        <p className="mt-2 text-(--text-secondary)">
          {__('Start your journey with a free account.')}
        </p>
      </div>
      <RegisterForm socialProviders={configuredSocialProviders()} />
    </main>
  );
}
