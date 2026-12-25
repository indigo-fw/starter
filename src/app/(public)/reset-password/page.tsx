import { ResetPasswordForm } from './ResetPasswordForm';
import type { Metadata } from 'next';

import { siteConfig } from '@/config/site';
import { requestBrand } from '@/core/lib/seo/metadata-site';
import { getServerTranslations } from '@/lib/translations-server';

export async function generateMetadata(): Promise<Metadata> {
  const brand = await requestBrand(siteConfig);
  const __ = await getServerTranslations();
  return {
    title: `${__('Reset Password')} | ${brand.name}`,
    description: __('Set a new password'),
    robots: { index: false, follow: true },
  };
}

export default async function ResetPasswordPage() {
  const __ = await getServerTranslations();
  return (
    <main className="app-container max-w-md py-16">
      <div className="mb-6">
        <h1 className="auth-title mb-0">{__('Reset Password')}</h1>
        <p className="mt-2 text-(--text-secondary)">
          {__('Enter your new password below.')}
        </p>
      </div>
      <ResetPasswordForm />
    </main>
  );
}
