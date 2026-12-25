// @vitest-environment node
import { localPreviewFeatureFlags } from '../indigo/local-preview-feature-flags';
import { expect, it } from 'vitest';

it('keeps omitted startup flags empty and snapshots explicit booleans', () => {
  expect(localPreviewFeatureFlags(undefined)).toEqual({
    receipt: {},
    environment: {},
  });
  const input = { EXAMPLE_ENABLED: true, OTHER_FEATURE_ENABLED: false };
  const flags = localPreviewFeatureFlags(input);
  input.EXAMPLE_ENABLED = false;
  expect(flags).toEqual({
    receipt: { EXAMPLE_ENABLED: true, OTHER_FEATURE_ENABLED: false },
    environment: { EXAMPLE_ENABLED: 'true', OTHER_FEATURE_ENABLED: 'false' },
  });
  expect(Object.isFrozen(flags.receipt)).toBe(true);
});

it('rejects credentials, target selection, injection, malformed and unbounded flags', () => {
  for (const input of [
    { DATABASE_URL: true },
    { NODE_OPTIONS: true },
    { MOCK_AI: true },
    { PATH: true },
    { PORT: true },
    { SOME_KEY: true },
    { EXAMPLE_ENABLED: 'true' },
    { EXAMPLE_ENABLED: 1 },
    { lowercase_ENABLED: true },
    [],
    Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [
        'FEATURE_' + index + '_ENABLED',
        true,
      ])
    ),
  ])
    expect(() => localPreviewFeatureFlags(input)).toThrow();
});
