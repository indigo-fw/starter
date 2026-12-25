import type { ModuleConfig } from '@/core/lib/module/module-config';

const config: ModuleConfig = {
  id: 'core-support',
  category: 'primitive',
  routers: [
    {
      name: 'supportChatRouter',
      key: 'supportChat',
      from: '@/core-support/routers/support-chat',
    },
    {
      name: 'supportRouter',
      key: 'support',
      from: '@/core-support/routers/support',
    },
  ],
  schema: [
    '@/core-support/schema/support-chat',
    '@/core-support/schema/support-tickets',
  ],
  serverInit: ['@/config/deps/support-deps'],
  jobs: [
    {
      name: 'startSupportChatCleanupWorker',
      from: '@/core-support/jobs/support-chat',
    },
  ],
  seed: [],
  layoutWidgets: [
    {
      name: 'SupportChatWidgetWrapper',
      from: '@/components/public/SupportChatWidgetWrapper',
    },
  ],
  pageWidgets: [],
  navItems: [
    {
      groupId: 'settings',
      name: 'Support',
      href: '/dashboard/settings/support',
      icon: 'LifeBuoy',
    },
  ],
  projectFiles: [
    'config/deps/support-deps.ts',
    'config/support-slots.tsx',
    'app/api/support/file/route.ts',
    'emails/en/support-ticket-new.html',
    'emails/en/support-ticket-reply.html',
    'emails/en/support-ticket-answer.html',
    'emails/cs/support-ticket-answer.html',
    'emails/da/support-ticket-answer.html',
    'emails/de/support-ticket-answer.html',
    'emails/es/support-ticket-answer.html',
    'emails/fi/support-ticket-answer.html',
    'emails/fr/support-ticket-answer.html',
    'emails/it/support-ticket-answer.html',
    'emails/ja/support-ticket-answer.html',
    'emails/ko/support-ticket-answer.html',
    'emails/nb/support-ticket-answer.html',
    'emails/nl/support-ticket-answer.html',
    'emails/pl/support-ticket-answer.html',
    'emails/pt/support-ticket-answer.html',
    'emails/sk/support-ticket-answer.html',
    'emails/sv/support-ticket-answer.html',
    'emails/tr/support-ticket-answer.html',
    'components/public/SupportChatWidgetWrapper.tsx',
    'app/dashboard/(panel)/settings/support/page.tsx',
    'app/dashboard/(panel)/settings/support/[id]/page.tsx',
    'app/dashboard/(panel)/settings/support/chat/[id]/page.tsx',
    'app/dashboard/(panel)/settings/support/chat/[id]/__tests__/queue.test.tsx',
    'app/(public)/account/support/page.tsx',
    'app/(public)/account/support/new/page.tsx',
    'app/(public)/account/support/[id]/page.tsx',
  ],
};

export default config;
