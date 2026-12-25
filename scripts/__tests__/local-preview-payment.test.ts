import { prepareLocalPreviewPayment } from '../indigo/local-preview-payment';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';

const files = [
  'src/config/payment-providers.ts',
  'src/core-payments/testing/local-payment-provider.ts',
  'src/core-subscriptions/lib/token-grants.ts',
  'src/server/auth.ts',
].map((path) => ({
  path,
  executable: false,
  content: Buffer.from('original:' + path),
}));
const fixture = {
  providerConfigurationSha256: createHash('sha256')
    .update(files[0]?.content ?? '')
    .digest('hex'),
  merchantOrigin: 'http://localhost:49876',
  signingSecret: 'a'.repeat(64),
};
const input = {
  files,
  fixture,
  mode: 'development' as const,
  compiledRuntime: false,
};

it('leaves ordinary previews byte-identical and without a payment fixture receipt', () => {
  expect(prepareLocalPreviewPayment({ ...input, fixture: undefined })).toEqual({
    files,
    receipt: null,
  });
});
it('replaces only the reviewed merchant configuration, binds both hashes, and omits the signing material from its receipt', () => {
  const result = prepareLocalPreviewPayment(input);
  expect(result.files.slice(1)).toEqual(files.slice(1));
  expect(files[0]?.content.toString()).toContain('original:');
  expect(result.files[0]?.content.toString()).toContain(
    'INDIGO_LOCAL_PAYMENT_FIXTURE_ONLY'
  );
  expect(result.files[0]?.content.toString()).toContain('LocalPaymentProvider');
  expect(result.receipt).toMatchObject({
    fixtureOnly: true,
    releaseQualified: false,
    originalSha256: fixture.providerConfigurationSha256,
    processor: 'local-test',
  });
  expect(JSON.stringify(result.receipt)).not.toContain(fixture.signingSecret);
  expect(result.receipt?.fixtureSha256).not.toBe(
    fixture.providerConfigurationSha256
  );
});
it('refuses production builds and retained compiler artifacts', () => {
  expect(() =>
    prepareLocalPreviewPayment({ ...input, mode: 'production' })
  ).toThrow('development-only');
  expect(() =>
    prepareLocalPreviewPayment({ ...input, compiledRuntime: true })
  ).toThrow('development-only');
});
it('refuses missing, omitted and duplicate module inputs', () => {
  for (let index = 0; index < 3; index++)
    expect(() =>
      prepareLocalPreviewPayment({
        ...input,
        files: files.filter((_, position) => index !== position),
      })
    ).toThrow('exactly one');
  expect(() =>
    prepareLocalPreviewPayment({ ...input, files: [...files, ...files] })
  ).toThrow('exactly one');
});
it('refuses stale reviewed configuration bytes', () => {
  expect(() =>
    prepareLocalPreviewPayment({
      ...input,
      fixture: { ...fixture, providerConfigurationSha256: 'b'.repeat(64) },
    })
  ).toThrow('changed since review');
});
it('refuses external merchants, credentials, paths, queries and malformed secret material', () => {
  for (const merchantOrigin of [
    'https://example.com',
    'http://localhost.evil.test',
    'http://user@localhost:1234',
    'http://localhost:1234/checkout',
    'http://localhost:1234/?x=1',
    'http://localhost:1234/#hash',
  ])
    expect(() =>
      prepareLocalPreviewPayment({
        ...input,
        fixture: { ...fixture, merchantOrigin },
      })
    ).toThrow();
  expect(() =>
    prepareLocalPreviewPayment({
      ...input,
      fixture: { ...fixture, signingSecret: 'unsafe' },
    })
  ).toThrow();
  expect(() =>
    prepareLocalPreviewPayment({
      ...input,
      fixture: Object.assign({}, fixture, { code: 'arbitrary replacement' }),
    })
  ).toThrow();
});
