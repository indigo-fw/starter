import type { GuestProvider } from './guest-social';

/** Every provider with a sign-in button. X is offered only where a project adds it itself. */
export type SocialProvider = GuestProvider | 'twitter';

/**
 * Sign-in providers of the running server. The pages pass them to the forms, so the buttons follow
 * the settings of the server and not the values that were present during the build.
 */
export function configuredSocialProviders(): GuestProvider[] {
  const configured: GuestProvider[] = [];
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)
    configured.push('google');
  if (process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET)
    configured.push('discord');
  return configured;
}
