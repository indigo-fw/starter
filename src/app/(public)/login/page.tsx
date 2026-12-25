import { LoginForm } from './LoginForm';
import type { Metadata } from 'next';

import { siteConfig } from '@/config/site';
import { SiteHandoffLinks } from '@/core/components/auth/SiteHandoffLinks';
import { publicDemoLogin } from '@/core/lib/auth/public-demo-login';
import { configuredSocialProviders } from '@/core/lib/auth/social-availability';
import { requestBrand } from '@/core/lib/seo/metadata-site';
import { getServerTranslations } from '@/lib/translations-server';

export async function generateMetadata(): Promise<Metadata> {
  const brand = await requestBrand(siteConfig);
  const __ = await getServerTranslations();
  return {
    title: `${__('Sign In')} | ${brand.name}`,
    description: __('Sign in to your account'),
    robots: { index: false, follow: true },
  };
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ site_handoff?: string; callbackUrl?: string }>;
}) {
  const __ = await getServerTranslations();
  const { callbackUrl, site_handoff: handoff } = await searchParams;

  return (
    <main className="app-container max-w-md py-16">
      <div className="mb-8 text-center">
        <h1 className="text-3xl font-bold">{__('Sign In')}</h1>
        <p className="mt-2 text-(--text-secondary)">
          {__('Welcome back! Sign in to your account.')}
        </p>
      </div>
      {handoff && (
        <p role="status" className="mb-4 text-center">
          {__('Sign in again to continue.')}
        </p>
      )}
      <LoginForm
        {...await publicDemoLogin()}
        socialProviders={configuredSocialProviders()}
      />
      <SiteHandoffLinks callbackUrl={callbackUrl} />
    </main>
  );
}
