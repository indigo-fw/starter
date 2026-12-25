import { headers } from 'next/headers';
import Image from 'next/image';

import { Link } from '@/components/Link';
import { CreateOrgCard } from '@/components/public/CreateOrgCard';
import { accountRoutes, publicAuthRoutes } from '@/config/routes';
import { displayEmail } from '@/core/lib/auth/display-email';
import { getServerTranslations } from '@/core/lib/i18n/translations-server';
import { redirect } from '@/i18n/navigation';
import { auth } from '@/lib/auth';
import { getLocale } from '@/lib/locale-server';
import { serverTRPC } from '@/lib/trpc/server';

export default async function AccountPage() {
  const __ = await getServerTranslations();
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user)
    return redirect({
      href: {
        pathname: publicAuthRoutes.login,
        query: { callbackUrl: accountRoutes.home },
      },
      locale: await getLocale(),
    });
  const user = session.user;
  const email = displayEmail(user);
  const userImage = (user as { image?: string | null }).image;

  // Check if user has any organizations
  const api = await serverTRPC();
  const orgs = await api.organizations.list();
  const hasOrgs = orgs.length > 0;

  if (!hasOrgs) {
    return (
      <div>
        <h1 className="mb-6 text-2xl font-bold">
          {__('Welcome')}, {user.name ?? __('there')}!
        </h1>
        <CreateOrgCard />
      </div>
    );
  }

  return (
    <div>
      <h1 className="mb-6 text-2xl font-bold">{__('Account Overview')}</h1>

      <div className="account-card mb-6 rounded-lg border border-(--border-primary) p-6">
        <div className="flex items-center gap-4">
          {userImage ? (
            <Image
              src={userImage}
              alt=""
              width={64}
              height={64}
              className="h-16 w-16 rounded-full object-cover"
              unoptimized
            />
          ) : (
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-brand-500 text-2xl font-medium text-white">
              {(user.name?.[0] ?? '?').toUpperCase()}
            </div>
          )}
          <div className="min-w-0 wrap-anywhere">
            <h2 className="text-lg font-semibold">{user.name}</h2>
            {email && (
              <p className="text-sm text-(--text-secondary)">
                <bdi>{email}</bdi>
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Link
          href={accountRoutes.settings}
          className="account-card rounded-lg border border-(--border-primary) p-4 transition-colors hover:bg-(--surface-secondary)"
        >
          <h3 className="font-medium">{__('Profile Settings')}</h3>
          <p className="mt-1 text-sm text-(--text-secondary)">
            {__('Update your name and profile information.')}
          </p>
        </Link>
        <Link
          href={accountRoutes.security}
          className="account-card rounded-lg border border-(--border-primary) p-4 transition-colors hover:bg-(--surface-secondary)"
        >
          <h3 className="font-medium">{__('Security')}</h3>
          <p className="mt-1 text-sm text-(--text-secondary)">
            {__('Change your password and manage sessions.')}
          </p>
        </Link>
        <Link
          href={accountRoutes.billing}
          className="account-card rounded-lg border border-(--border-primary) p-4 transition-colors hover:bg-(--surface-secondary)"
        >
          <h3 className="font-medium">{__('Billing')}</h3>
          <p className="mt-1 text-sm text-(--text-secondary)">
            {__('Manage your subscription and payment methods.')}
          </p>
        </Link>
        <Link
          href={accountRoutes.support}
          className="account-card rounded-lg border border-(--border-primary) p-4 transition-colors hover:bg-(--surface-secondary)"
        >
          <h3 className="font-medium">{__('Support')}</h3>
          <p className="mt-1 text-sm text-(--text-secondary)">
            {__('View your support tickets or create a new one.')}
          </p>
        </Link>
      </div>
    </div>
  );
}
