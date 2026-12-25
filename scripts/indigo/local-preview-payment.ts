import type { SnapshotFile } from './source-snapshot';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export interface LocalPreviewPaymentFixture {
  /** Pins the real project configuration being substituted in the disposable copy. */
  providerConfigurationSha256: string;
  merchantOrigin: string;
  signingSecret: string;
}

const fixtureSchema = z
  .object({
    providerConfigurationSha256: z.string().regex(/^[a-f0-9]{64}$/),
    merchantOrigin: z.string().url().max(200),
    signingSecret: z.string().regex(/^[a-f0-9]{64,128}$/),
  })
  .strict();
const configurationPath = 'src/config/payment-providers.ts';
const hash = (content: Buffer) =>
  createHash('sha256').update(content).digest('hex');

/** Fixed local processor composition, never arbitrary fixture code or application policy patches. */
export function prepareLocalPreviewPayment(input: {
  files: readonly SnapshotFile[];
  fixture: LocalPreviewPaymentFixture | undefined;
  mode: 'development' | 'production';
  compiledRuntime: boolean;
}) {
  if (input.fixture === undefined)
    return { files: [...input.files], receipt: null };
  if (input.mode !== 'development' || input.compiledRuntime)
    throw new Error(
      'Local payment fixtures are development-only and cannot qualify a release package'
    );
  const fixture = fixtureSchema.parse(input.fixture);
  const origin = new URL(fixture.merchantOrigin);
  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  )
    throw new Error('Local merchant must be an exact loopback origin');
  for (const path of [
    configurationPath,
    'src/core-payments/testing/local-payment-provider.ts',
    'src/core-subscriptions/lib/token-grants.ts',
  ]) {
    if (input.files.filter((file) => file.path === path).length !== 1)
      throw new Error(
        'Local payment fixture requires exactly one selected file: ' + path
      );
  }
  const current = input.files.find((file) => file.path === configurationPath);
  if (!current || hash(current.content) !== fixture.providerConfigurationSha256)
    throw new Error('Local payment fixture configuration changed since review');
  const content =
    Buffer.from(`// INDIGO_LOCAL_PAYMENT_FIXTURE_ONLY: generated in a disposable development preview.
import type { PaymentProviderConfig } from '@/core-payments/types/payment';
import { registerPaymentProvider } from '@/core-payments/lib/factory';
import { LocalPaymentProvider } from '@/core-payments/testing/local-payment-provider';
import { addMonthsClamped } from '@/core-subscriptions/lib/token-grants';
let instance: LocalPaymentProvider | undefined;
function processor() {
  return instance ??= new LocalPaymentProvider({
    providerId: 'stripe',
    merchantOrigin: ${JSON.stringify(origin.origin)},
    signingSecret: ${JSON.stringify(fixture.signingSecret)},
    periodEnd: (start, interval) => addMonthsClamped(start, interval === 'monthly' ? 1 : interval === 'quarterly' ? 3 : 12),
  });
}
registerPaymentProvider('stripe', async () => processor(), 'indigo.local-payment-preview');
export const PAYMENT_PROVIDERS: PaymentProviderConfig[] = [{ id: 'stripe', name: 'Local test merchant', description: 'Synthetic payment only', enabled: true, supportsRecurring: true, allowedIntervals: ['monthly', 'quarterly', 'yearly'] }];
export function getProviderConfig(id: string) { return PAYMENT_PROVIDERS.find(provider => provider.id === id); }
export function getEnabledProviderConfigs() { processor(); return PAYMENT_PROVIDERS; }
`);
  return {
    files: input.files.map((file) =>
      file.path === configurationPath ? { ...file, content } : file
    ),
    receipt: {
      fixtureOnly: true as const,
      releaseQualified: false as const,
      providerId: 'stripe',
      processor: 'local-test',
      configurationPath,
      originalSha256: fixture.providerConfigurationSha256,
      fixtureSha256: hash(content),
      merchantOrigin: origin.origin,
    },
  };
}
