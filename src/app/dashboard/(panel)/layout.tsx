import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { AdminSidebar } from '@/components/admin/AdminSidebar';
import { DashboardShellWrapper } from '@/components/admin/DashboardShellWrapper';
import { Toaster } from '@/core/components/Toaster';
import { PreferencesHydrator } from '@/core/components/dashboard/PreferencesHydrator';
import { Policy } from '@/core/policy';
import { auth } from '@/lib/auth';

export default async function PanelLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Every procedure checks the role itself. This only keeps the empty panel from members.
  // Without a session the pages ask for the sign-in or the second factor on their own.
  const session = await auth.api.getSession({ headers: await headers() });
  if (session && !Policy.for(session.user.role).can('section.dashboard'))
    redirect('/');

  return (
    <>
      <AdminSidebar />
      <PreferencesHydrator />
      <DashboardShellWrapper>{children}</DashboardShellWrapper>
      <Toaster />
    </>
  );
}
