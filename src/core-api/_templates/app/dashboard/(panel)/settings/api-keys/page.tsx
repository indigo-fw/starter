'use client';

import { KeyReview } from '@/core-api/components/KeyReview';
import { useAdminTranslations } from '@/lib/translations';

export default function ApiKeysPage() {
  const __ = useAdminTranslations();

  return (
    <div className="dash-container">
      <div className="dash-header">
        <h1>{__('API Keys')}</h1>
        <p className="text-muted">{__('Review organization API keys.')}</p>
      </div>
      <div className="dash-main">
        <div className="dash-inner">
          <KeyReview />
        </div>
      </div>
    </div>
  );
}
