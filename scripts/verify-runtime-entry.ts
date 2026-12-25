/** Explicit compile-only check for an already materialized source-profile fixture. */
import type { RuntimeEntrySource } from './indigo/runtime-entry';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(
    'Use verify-module-profiles.ts PROFILE --runtime-entry. Add --migration-entry for the operator. Retain each entry separately with --runtime-output ABSOLUTE_NEW_DIR or --migration-output ABSOLUTE_NEW_DIR. This internal --run command compiles an existing isolated source profile; --entry migration selects only src/scripts/migrate.ts; optional --output only copies verified emitted files. It never starts its server.'
  );
} else {
  try {
    let entrypoint: RuntimeEntrySource = 'server.ts';
    const entryAt = args.indexOf('--entry');
    if (entryAt >= 0) {
      if (
        args.lastIndexOf('--entry') !== entryAt ||
        args[entryAt + 1] !== 'migration'
      )
        throw new Error(
          'Use --entry migration only for the reviewed migration runner'
        );
      entrypoint = 'src/scripts/migrate.ts';
      args.splice(entryAt, 2);
    }
    const output =
      args.length === 3 && args[1] === '--output' ? args[2] : undefined;
    if (
      args[0] !== '--run' ||
      !(
        args.length === 1 ||
        (args.length === 3 &&
          output &&
          isAbsolute(output) &&
          output.length <= 4096)
      )
    )
      throw new Error(
        'Explicit --run and optional --output ABSOLUTE_NEW_DIR are required'
      );
    const root = realpathSync(process.cwd());
    function read(name: string, max: number): Buffer {
      const file = join(root, name),
        stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > max)
        throw new Error('Invalid source profile descriptor');
      return readFileSync(file);
    }
    const raw = read('profile-verification.json', 2 * 1024 * 1024);
    const { z } = await import('zod');
    const moduleId = z
      .string()
      .max(80)
      .regex(/^core-[a-z0-9]+(?:-[a-z0-9]+)*$/);
    const descriptor = z
      .object({
        formatVersion: z.literal(1),
        kind: z.literal('source-verification-only'),
        revision: z.string().regex(/^[a-f0-9]{40,64}$/),
        workingTree: z.literal(true),
        profile: z
          .object({
            name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
            modules: z.array(moduleId).max(128),
            omittedModules: z.array(moduleId).max(128),
            omittedProjectFiles: z
              .array(z.string().min(1).max(2048))
              .max(16384),
          })
          .strict(),
        sourceManifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .parse(JSON.parse(raw.toString('utf8')));
    const manifest = read('indigo-source-manifest.json', 32 * 1024 * 1024);
    if (
      createHash('sha256').update(manifest).digest('hex') !==
      descriptor.sourceManifestSha256
    )
      throw new Error('Source profile manifest changed');
    // Help and invalid descriptors must not load the compiler or packaging graph.
    const { verifyRuntimeEntry } = await import('./indigo/runtime-entry');
    const {
      captureRuntimeEntryArtifact,
      materializeRuntimeEntryArtifact,
      runtimeEntryArtifactReceipt,
    } = await import('./indigo/runtime-entry-artifact');
    const input = {
      root,
      profile: descriptor.profile,
      entrypoint,
      build: (config: Parameters<typeof Bun.build>[0]) => Bun.build(config),
    };
    const compiled = output ? await captureRuntimeEntryArtifact(input) : null;
    const artifact =
      compiled && output
        ? materializeRuntimeEntryArtifact(compiled, output)
        : null;
    const report = compiled
      ? runtimeEntryArtifactReceipt(compiled).compilation
      : await verifyRuntimeEntry(input);
    console.log(
      JSON.stringify({
        runtimeEntry: report,
        ...(artifact ? { runtimeEntryArtifact: artifact } : {}),
        bunVersion: Bun.version,
        revision: descriptor.revision,
        workingTree: true,
        sourceManifestSha256: descriptor.sourceManifestSha256,
      })
    );
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message.slice(0, 4096)
        : 'Runtime entry verification failed'
    );
    process.exitCode = 1;
  }
}
