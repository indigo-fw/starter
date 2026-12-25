'use client';

import { Suspense } from 'react';
// eslint-disable-next-line no-restricted-imports -- the OAuth callbackURL must be the literal browser path incl. locale prefix; the i18n usePathname strips it
import { usePathname } from 'next/navigation';
import { useRouter } from '@/i18n/navigation';
import { Dialog } from '@/core/components/overlays/Dialog';
import { useAuthDialogStore } from '@/store/auth-dialog-store';
import { LoginForm } from '@/app/(public)/login/LoginForm';
import { RegisterForm } from '@/app/(public)/register/RegisterForm';
import type { SocialProvider } from '@/core/lib/auth/social-availability';
import { useTranslations } from '@/lib/translations';

interface AuthDialogOptions {
  socialProviders?: SocialProvider[];
}

function LoginDialogInner({ socialProviders }: AuthDialogOptions) {
  const router = useRouter();
  const pathname = usePathname();
  const { showLoginDialog, closeDialog, openRegisterDialog } = useAuthDialogStore();
  const __ = useTranslations();

  const handleSuccess = () => {
    closeDialog();
    router.refresh();
  };

  return (
    <Dialog open={showLoginDialog} onClose={closeDialog} size="sm" zoomFromClick>
      <Dialog.Header onClose={closeDialog}>{__('Sign In')}</Dialog.Header>
      <Dialog.Body>
        <Suspense fallback={null}>
          <LoginForm
            onSuccess={handleSuccess}
            onSwitchToRegister={openRegisterDialog}
            socialCallbackUrl={pathname}
            socialProviders={socialProviders}
          />
        </Suspense>
      </Dialog.Body>
    </Dialog>
  );
}

function RegisterDialogInner({ socialProviders }: AuthDialogOptions) {
  const router = useRouter();
  const pathname = usePathname();
  const { showRegisterDialog, closeDialog, openLoginDialog } = useAuthDialogStore();
  const __ = useTranslations();

  const registrationEnabled = process.env.NEXT_PUBLIC_REGISTRATION_ENABLED !== 'false';

  const handleSuccess = () => {
    closeDialog();
    router.refresh();
  };

  return (
    <Dialog open={showRegisterDialog} onClose={closeDialog} size="sm" zoomFromClick>
      <Dialog.Header onClose={closeDialog}>{__('Create Account')}</Dialog.Header>
      <Dialog.Body>
        {registrationEnabled ? (
          <Suspense fallback={null}>
            <RegisterForm
              onSuccess={handleSuccess}
              onSwitchToLogin={openLoginDialog}
              socialCallbackUrl={pathname}
              socialProviders={socialProviders}
            />
          </Suspense>
        ) : (
          <p className="text-(--text-secondary) text-sm">
            {__('Registration is currently not available. Please contact us for access.')}
          </p>
        )}
      </Dialog.Body>
    </Dialog>
  );
}

export function AuthDialogs({ socialProviders }: AuthDialogOptions = {}) {
  return (
    <>
      <LoginDialogInner socialProviders={socialProviders} />
      <RegisterDialogInner socialProviders={socialProviders} />
    </>
  );
}
