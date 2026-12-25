import { headers } from 'next/headers';
import 'server-only';

// This pair is deliberately public on Indigo's disposable demo. Neither
// development mode nor a crawler profile alone authorizes publication.
export async function publicDemoLogin() {
  if (
    process.env.INDIGO_ROBOTS_PROFILE !== 'demo' ||
    process.env.BETTER_AUTH_URL !== 'https://demo.indigo-fw.dev'
  )
    return {};
  if ((await headers()).get('host')?.toLowerCase() !== 'demo.indigo-fw.dev')
    return {};
  const email = process.env.INDIGO_PUBLIC_DEMO_EMAIL?.trim();
  const password = process.env.INDIGO_PUBLIC_DEMO_PASSWORD;
  if (
    !email ||
    !password?.trim() ||
    email.length > 254 ||
    password.length > 256 ||
    email.toLowerCase() ===
      process.env.INIT_ADMIN_EMAIL?.trim().toLowerCase() ||
    password === process.env.INIT_ADMIN_PASSWORD
  )
    return {};
  return { devEmail: email, devPassword: password, isDemo: true };
}
