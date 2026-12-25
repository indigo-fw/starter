import './assets/admin.css';
import type { Metadata } from 'next';
import { getLocale, getMessages } from 'next-intl/server';

import { IntlClientProvider } from '@/core/lib/i18n/IntlClientProvider';
import { getAdminMessages } from '@/core/lib/i18n/admin-messages';

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const locale = await getLocale();
  const [publicMessages, adminMessages] = await Promise.all([
    getMessages(),
    getAdminMessages(),
  ]);

  // Merge admin messages into public — admin keys override on conflict
  const messages = { ...(publicMessages as Record<string, unknown>) };
  for (const [ns, keys] of Object.entries(adminMessages)) {
    messages[ns] = {
      ...((messages[ns] as Record<string, string>) ?? {}),
      ...(keys as Record<string, string>),
    };
  }

  return (
    <IntlClientProvider locale={locale} messages={messages}>
      {children}
    </IntlClientProvider>
  );
}
