import type { RuntimeEntryReport } from './runtime-entry';
import { MAX_RUNTIME_ENTRY_OUTPUTS } from './runtime-entry-limits';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/),
  local = z.string().min(1).max(2048);
const file = z
  .object({
    path: local,
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(128 * 1024 * 1024),
    sha256: digest,
  })
  .strict();
export const runtimeEntryReportSchema = z
  .object({
    formatVersion: z.literal(1),
    kind: z.literal('runtime-entry-compile-verification-only'),
    profile: z.string().min(1).max(64),
    entrypoint: z.enum(['server.ts', 'src/scripts/migrate.ts']),
    target: z.literal('bun'),
    splitChunks: z.boolean(),
    sourceSha256: digest,
    inputs: z
      .array(
        z
          .object({
            path: local,
            bytes: z.number().int().nonnegative(),
            sha256: digest,
            compilerBytes: z.number().int().nonnegative(),
            compilerSha256: digest,
          })
          .strict()
      )
      .max(20000),
    outputs: z.array(file).min(1).max(MAX_RUNTIME_ENTRY_OUTPUTS),
    discardedCompilerFacades: z
      .array(
        file.extend({
          compiler: z.literal('bun-1.4.4'),
          reason: z.literal('unreachable-empty-reexport'),
        })
      )
      .max(MAX_RUNTIME_ENTRY_OUTPUTS),
    externalImports: z.array(z.string().min(1).max(4096)).max(20000),
    externalImportSites: z
      .array(
        z
          .object({
            from: local,
            specifier: z.string().min(1).max(4096),
            kind: z.enum([
              'import',
              'dynamic-import',
              'require',
              'require-resolve',
            ]),
            occurrences: z.number().int().positive(),
          })
          .strict()
      )
      .max(20000),
    outputImports: z
      .array(
        z
          .object({
            from: local,
            to: local,
            specifier: z.string().min(1).max(4096),
          })
          .strict()
      )
      .max(20000),
    compilerByteAdjustments: z
      .array(
        z
          .object({
            path: local,
            compiler: z.literal('bun-1.3.8'),
            metadataBytes: z.number().int().nonnegative(),
            emittedBytes: z.number().int().nonnegative(),
            chunkSpecifierBytes: z.number().int().nonnegative(),
          })
          .strict()
      )
      .max(MAX_RUNTIME_ENTRY_OUTPUTS),
    runtimeStarted: z.literal(false),
    dependencyClosureVerified: z.literal(false),
    deployableArtifact: z.literal(false),
  })
  .strict()
  .refine(
    (report) =>
      report.outputs.length + report.discardedCompilerFacades.length <=
      MAX_RUNTIME_ENTRY_OUTPUTS,
    'Runtime output inventory exceeds limit'
  ) satisfies z.ZodType<RuntimeEntryReport>;
