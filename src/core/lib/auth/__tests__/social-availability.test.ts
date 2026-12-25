import { configuredSocialProviders } from '../social-availability';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

it('offers only providers with both values on the running server', () => {
  vi.stubEnv('GOOGLE_CLIENT_ID', 'fixture-google');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'fixture-secret');
  vi.stubEnv('DISCORD_CLIENT_ID', 'fixture-discord');
  vi.stubEnv('DISCORD_CLIENT_SECRET', '');
  expect(configuredSocialProviders()).toEqual(['google']);
  vi.stubEnv('DISCORD_CLIENT_SECRET', 'fixture-secret');
  expect(configuredSocialProviders()).toEqual(['google', 'discord']);
  vi.stubEnv('GOOGLE_CLIENT_SECRET', '');
  vi.stubEnv('DISCORD_CLIENT_ID', '');
  expect(configuredSocialProviders()).toEqual([]);
});
