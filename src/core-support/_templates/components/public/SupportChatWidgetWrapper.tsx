'use client';

import { accountRoutes } from '@/config/routes';
import { SupportChatWidget } from '@/core-support/components/SupportChatWidget';
import { useSupportViewer } from '@/core-support/components/useSupportViewer';
import { supportChatConfig } from '@/core-support/config';
import { useHydrated } from '@/core/hooks/useHydrated';
import { clientEnv } from '@/lib/env-client';
import { useBlankTranslations } from '@/lib/translations';

export function SupportChatWidgetWrapper() {
  // A cached client session can resolve before the public layout hydrates.
  const hydrated = useHydrated();
  return hydrated && clientEnv.NEXT_PUBLIC_SUPPORT_CHAT_ENABLED ? (
    <SessionWidget />
  ) : null;
}

function SessionWidget() {
  const __ = useBlankTranslations();
  const session = useSupportViewer();
  if (!session) return null;

  return (
    <SupportChatWidget
      key={session.key}
      __={__}
      welcomeMessage={supportChatConfig.welcomeMessage}
      placeholder={supportChatConfig.placeholder}
      supportUrl={accountRoutes.supportDetail}
    />
  );
}
