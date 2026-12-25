'use client';

import {
  CreditCard,
  FileText,
  FolderOpen,
  Image,
  Layers,
  TrendingUp,
  Users,
} from 'lucide-react';

import { adminPanel } from '@/config/routes';
import StatCard from '@/core/components/dashboard/StatCard';
import { PostType } from '@/core/types/cms';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

/** The line below the greeting of the administration. */
export function DashboardIntro() {
  const __ = useAdminTranslations();
  return (
    <p className="mt-2 text-(--text-secondary)">
      {__('Welcome to Indigo admin panel.')}
    </p>
  );
}

/** What the administration opens with, above the widgets that staff arrange. */
export function DashboardHome() {
  const __ = useAdminTranslations();
  const pageCounts = trpc.cms.counts.useQuery({ type: PostType.PAGE });
  const blogCounts = trpc.cms.counts.useQuery({ type: PostType.BLOG });
  const catCounts = trpc.categories.counts.useQuery();
  const userCounts = trpc.users.counts.useQuery();
  const mediaCounts = trpc.media.count.useQuery();
  // Refused for staff without the billing section, who then see no money.
  const billing = trpc.billing.getStats.useQuery(undefined, { retry: false });
  return (
    <>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <StatCard
          label={__('Pages')}
          count={pageCounts.data?.all}
          href={adminPanel.cms('pages')}
          icon={FileText}
          color="blue"
        />
        <StatCard
          label={__('Blog Posts')}
          count={blogCounts.data?.all}
          href={adminPanel.cms('blog')}
          icon={Layers}
          color="green"
        />
        <StatCard
          label={__('Categories')}
          count={catCounts.data?.all}
          href={adminPanel.cms('categories')}
          icon={FolderOpen}
          color="orange"
        />
        <StatCard
          label={__('Users')}
          count={userCounts.data?.all}
          href={adminPanel.users}
          icon={Users}
          color="purple"
        />
        <StatCard
          label={__('Media Files')}
          count={mediaCounts.data?.count}
          href={adminPanel.media}
          icon={Image}
          color="blue"
        />
      </div>
      {billing.data && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <StatCard
            label={__('Active Subscriptions')}
            count={billing.data.totalActive}
            href={adminPanel.settingsBilling}
            icon={CreditCard}
            color="green"
          />
          <StatCard
            label={__('MRR')}
            // Several currencies have no common sum.
            count={
              billing.data.mrr === null
                ? undefined
                : Math.round(billing.data.mrr / 100)
            }
            href={adminPanel.settingsBilling}
            icon={TrendingUp}
            color="blue"
          />
          <StatCard
            label={__('Churn (30d)')}
            count={billing.data.churn.canceled30d}
            href={adminPanel.settingsBilling}
            icon={Users}
            color="orange"
          />
        </div>
      )}
    </>
  );
}
