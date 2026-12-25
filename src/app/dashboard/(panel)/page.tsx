'use client';

import { DashboardWidgetGrid } from '@/components/admin/DashboardWidgetGrid';
import { DashboardHome, DashboardIntro } from '@/config/dashboard-home';
import {
  DASHBOARD_WIDGETS,
  DEFAULT_HIDDEN_WIDGETS,
  DEFAULT_WIDGET_ORDER,
} from '@/config/dashboard-widgets';
import { siteConfig } from '@/config/site';
import { DashboardConfig } from '@/core/components/dashboard/DashboardConfig';
import { useHydrated } from '@/core/hooks/useHydrated';
import { useSession } from '@/lib/auth-client';
import { useAdminTranslations } from '@/lib/translations';

export default function DashboardPage() {
  const __ = useAdminTranslations();
  const { data: session } = useSession();
  const hydrated = useHydrated();
  const name = hydrated && session?.user?.name?.split(' ')[0];
  return (
    <main className="dash-main">
      <div className="dash-inner space-y-6">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-(--text-primary)">
              {name ? __('Hello {name}', { name }) : siteConfig.name}
            </h1>
            <DashboardIntro />
          </div>
          <DashboardConfig
            widgets={DASHBOARD_WIDGETS}
            defaultOrder={DEFAULT_WIDGET_ORDER}
            defaultHidden={DEFAULT_HIDDEN_WIDGETS}
          />
        </div>
        <DashboardHome />
        <DashboardWidgetGrid />
      </div>
    </main>
  );
}
