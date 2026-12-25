'use client';

import type { ReactNode } from 'react';

import {
  ExternalLink,
  FileText,
  History,
  LifeBuoy,
  Sparkles,
  Users,
} from 'lucide-react';
import Link from 'next/link';

import { adminPanel } from '@/config/routes';
import { dataTranslations, useAdminTranslations } from '@/lib/translations';

const _d = dataTranslations('General');
const ACTIONS = [
  {
    href: '/dashboard/settings/chat/characters/new',
    label: _d('New character'),
    icon: Sparkles,
  },
  { href: adminPanel.users, label: _d('Find a member'), icon: Users },
  {
    href: '/dashboard/settings/chat/conversations',
    label: _d('Find a chat'),
    icon: History,
  },
  { href: adminPanel.settingsSupport, label: _d('Tickets'), icon: LifeBuoy },
  { href: adminPanel.cmsNew('blog'), label: _d('New Post'), icon: FileText },
];

export default function QuickActionsWidget({
  dragHandle,
}: {
  dragHandle?: ReactNode;
}) {
  const __ = useAdminTranslations();

  return (
    <div className="card flex flex-col overflow-hidden">
      <div className="widget-header">
        <div className="flex items-center gap-2">
          {dragHandle}
          <h2 className="h2">{__('Quick Actions')}</h2>
        </div>
      </div>
      <div className="quick-actions-grid grid grid-cols-2 gap-2 p-4">
        {ACTIONS.map(({ href, label, icon: Icon }) => (
          <Link
            key={href}
            href={href}
            className="btn btn-secondary justify-center"
          >
            <Icon className="h-4 w-4" />
            {__(label)}
          </Link>
        ))}
        <a
          href="/"
          target="_blank"
          rel="noopener noreferrer"
          className="btn btn-secondary justify-center"
        >
          <ExternalLink className="h-4 w-4" />
          {__('View Site')}
        </a>
      </div>
    </div>
  );
}
