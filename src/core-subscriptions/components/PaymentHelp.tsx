'use client';
import { Link } from '@/components/Link';
import { accountRoutes } from '@/config/routes';
import { INSTALLED_MODULE_IDS } from '@/generated/module-nav';
import { useBlankTranslations } from '@/lib/translations';

export function PaymentHelp() {
  const __ = useBlankTranslations();
  if (!INSTALLED_MODULE_IDS.includes('core-support')) return null;
  return (
    <Link
      href={{ pathname: accountRoutes.supportNew, query: { topic: 'payment' } }}
      className="mt-4 inline-flex min-h-10 items-center text-sm underline underline-offset-2 focus-visible:outline-2"
      prefetch={false}
    >
      {__('Get help with a payment')}
    </Link>
  );
}
