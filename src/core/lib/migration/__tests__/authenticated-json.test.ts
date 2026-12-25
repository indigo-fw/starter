// @vitest-environment node
import {
  openAuthenticatedJson,
  sealAuthenticatedJson,
} from '../authenticated-json';
import { createHash, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';

const context = 'synthetic-history-source-v1';
it('roundtrips complete JSON values without files or mutating caller keys', () => {
  const key = randomBytes(32),
    saved = Buffer.from(key);
  for (const value of [
    null,
    'null',
    { text: 'Synthetic Ž\n\t', nested: [1, true, null] },
  ]) {
    const sealed = sealAuthenticatedJson(value, key, context);
    expect(
      openAuthenticatedJson(sealed.ciphertext, sealed.manifest, key, context)
    ).toEqual(value);
  }
  expect(key).toEqual(saved);
});
it('uses fresh IVs and authenticates key, purpose/scope, all bytes and manifests', () => {
  const key = randomBytes(32),
    first = sealAuthenticatedJson({ text: 'Synthetic private' }, key, context),
    second = sealAuthenticatedJson({ text: 'Synthetic private' }, key, context);
  expect(first.manifest.iv).not.toBe(second.manifest.iv);
  const damaged = Buffer.from(first.ciphertext);
  damaged[0] = (damaged[0] ?? 0) ^ 1;
  expect(() =>
    openAuthenticatedJson(damaged, first.manifest, key, context)
  ).toThrow('Complete authenticated');
  expect(() =>
    openAuthenticatedJson(
      damaged,
      {
        ...first.manifest,
        ciphertextSha256: createHash('sha256').update(damaged).digest('hex'),
      },
      key,
      context
    )
  ).toThrow();
  expect(() =>
    openAuthenticatedJson(
      first.ciphertext,
      first.manifest,
      randomBytes(32),
      context
    )
  ).toThrow();
  expect(() =>
    openAuthenticatedJson(
      first.ciphertext,
      first.manifest,
      key,
      context + 'other'
    )
  ).toThrow();
  for (const change of [
    { tag: '0'.repeat(32) },
    { iv: '0'.repeat(24) },
    { plaintextSha256: '0'.repeat(64) },
    { plaintextBytes: first.manifest.plaintextBytes + 1 },
    { extra: 'untrusted' },
  ])
    expect(() =>
      openAuthenticatedJson(
        first.ciphertext,
        { ...first.manifest, ...change },
        key,
        context
      )
    ).toThrow();
});
it('refuses unsupported JSON, invalid keys/contexts and explicit size overruns', () => {
  const key = randomBytes(32),
    sealed = sealAuthenticatedJson({ text: 'Synthetic' }, key, context);
  for (const value of [
    { missing: undefined },
    { n: Infinity },
    { n: BigInt(1) },
  ])
    expect(() => sealAuthenticatedJson(value, key, context)).toThrow();
  expect(() => sealAuthenticatedJson('large', key, context, 1)).toThrow();
  expect(() =>
    openAuthenticatedJson(sealed.ciphertext, sealed.manifest, key, context, 1)
  ).toThrow();
  expect(() => sealAuthenticatedJson(null, randomBytes(31), context)).toThrow();
  expect(() => sealAuthenticatedJson(null, key, '')).toThrow();
  expect(() => sealAuthenticatedJson(null, key, context, 0)).toThrow();
});
