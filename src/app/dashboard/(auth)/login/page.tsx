import { LoginPageClient } from './LoginPageClient';

import { publicDemoLogin } from '@/core/lib/auth/public-demo-login';

export default async function LoginPage() {
  return <LoginPageClient {...await publicDemoLogin()} />;
}
