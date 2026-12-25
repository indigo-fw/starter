import { ForgotPasswordForm } from './ForgotPasswordForm';
import type { Metadata } from 'next';

import { siteConfig } from '@/config/site';
import { requestBrand } from '@/core/lib/seo/metadata-site';
import { getServerTranslations } from '@/lib/translations-server';

export async function generateMetadata(): Promise<Metadata> {
  const brand = await requestBrand(siteConfig);
  const __ = await getServerTranslations();
  return {
    title: `${__('Forgot Password')} | ${brand.name}`,
    description: __('Reset your password'),
    robots: { index: false, follow: true },
  };
}

export default async function ForgotPasswordPage() {
  const __ = await getServerTranslations();
  return (
    <main className="app-container max-w-md py-16">
      <div className="mb-6">
        <h1 className="auth-title mb-0">{__('Forgot Password')}</h1>
        <p className="mt-2 text-(--text-secondary)">
          {__('Enter your email to receive a reset link.')}
        </p>
      </div>
      <ForgotPasswordForm />
    </main>
  );
}
