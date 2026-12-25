import { z } from 'zod';

/** Explicit local-mock startup flags, never inherited credentials, listener settings or runtime injection. */
export function localPreviewFeatureFlags(input: unknown) {
  const receipt = z
    .record(z.string().regex(/^[A-Z][A-Z0-9_]{0,70}_ENABLED$/), z.boolean())
    .refine((flags) => Object.keys(flags).length <= 32)
    .parse(input === undefined ? {} : input);
  return {
    receipt: Object.freeze(receipt),
    environment: Object.fromEntries(
      Object.entries(receipt).map(([key, value]) => [key, String(value)])
    ),
  };
}
