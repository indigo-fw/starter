import {
  captureInstalledDependencySelection,
  captureInstalledDependencySnapshot,
} from './installed-dependency-snapshot';
import { materializeMigrationOperatorArtifact } from './migration-operator-artifact';
import { runtimeEntryReportSchema } from './runtime-entry-report';
import { createRuntimeTraceProjector } from './runtime-trace-projection';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/),
  local = z.string().min(1).max(2048),
  absolute = z
    .string()
    .min(1)
    .max(4096)
    .refine((p) => isAbsolute(p) && resolve(p) === p),
  file = z
    .object({
      path: local,
      bytes: z
        .number()
        .int()
        .nonnegative()
        .max(128 * 1024 * 1024),
      sha256: digest,
    })
    .strict(),
  moduleId = z
    .string()
    .max(80)
    .regex(/^core-[a-z0-9]+(?:-[a-z0-9]+)*$/);
const profile = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    modules: z.array(moduleId).max(128),
    omittedModules: z.array(moduleId).max(128),
    omittedProjectFiles: z.array(local).max(16384),
  })
  .strict()
  .refine(
    (p) =>
      new Set(p.modules).size === p.modules.length &&
      new Set(p.omittedModules).size === p.omittedModules.length &&
      !p.modules.some((id) => p.omittedModules.includes(id))
  );
const jobSchema = z
  .object({
    formatVersion: z.literal(1),
    kind: z.literal('migration-operator-package-job'),
    target: z
      .object({
        platform: z.string().min(1).max(32),
        arch: z.string().min(1).max(32),
      })
      .strict(),
    profile,
    sourceRevision: z.string().regex(/^[a-f0-9]{40,64}$/),
    sourceManifestSha256: digest,
    compilation: runtimeEntryReportSchema.safeExtend({
      entrypoint: z.literal('src/scripts/migrate.ts'),
    }),
    compiledDirectory: absolute,
    assetsDirectory: absolute,
    assets: z.array(file).min(1).max(10000),
    projectManifest: z.object({ directory: absolute, file }).strict(),
    dependencyInstall: z
      .object({
        projectRoot: absolute,
        dependencyRoot: absolute,
        snapshotDigest: digest,
      })
      .strict(),
    trace: z
      .object({
        sourceTracePath: absolute,
        tracePath: absolute,
        traceSha256: digest,
        roots: z
          .array(
            z
              .object({
                sourceDirectory: absolute,
                artifactDirectory: z.string().max(2048),
                files: z.array(file).max(100000),
                directories: z.array(local).max(10000).optional(),
              })
              .strict()
          )
          .min(1)
          .max(16),
        aliases: z
          .array(z.object({ sourcePath: absolute, file }).strict())
          .max(128)
          .optional(),
        warnings: z.array(z.string().max(32768)).max(2000),
      })
      .strict(),
  })
  .strict();
function read(p: string, expected: string) {
  const s = lstatSync(p);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    realpathSync(p) !== p ||
    s.size > 32 * 1024 * 1024
  )
    throw new Error('A bounded canonical packaging input is required');
  const b = readFileSync(p);
  if (
    b.length !== s.size ||
    createHash('sha256').update(b).digest('hex') !== expected
  )
    throw new Error('Migration packaging input hash mismatch');
  return b;
}
function inside(root: string, p: string) {
  const rel = relative(root, p);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
  );
}
/** Explicit local copy only. No compilation, install, Git, application or SQL execution. */
export function runMigrationOperatorPackagingCli(
  argv: readonly string[],
  print: (text: string) => void
): void {
  if (argv.length === 1 && argv[0] === '--help') {
    print(
      'Usage: bun scripts/package-migration-operator.ts --input JOB_JSON --input-sha256 SHA256 --artifact NEW_ABSOLUTE_DIR --receipt NEW_ABSOLUTE_JSON. Packages only; never applies SQL.'
    );
    return;
  }
  const args = [...argv],
    values = new Map<string, string>();
  while (args.length) {
    const key = args.shift(),
      value = args.shift();
    if (
      !key ||
      !['--input', '--input-sha256', '--artifact', '--receipt'].includes(key) ||
      !value ||
      value.startsWith('--') ||
      values.has(key)
    )
      throw new Error('Invalid migration packaging arguments; use --help');
    values.set(key, value);
  }
  const input = values.get('--input'),
    hash = values.get('--input-sha256'),
    artifact = values.get('--artifact'),
    receipt = values.get('--receipt');
  if (!input || !hash || !artifact || !receipt)
    throw new Error('All migration packaging arguments are required');
  digest.parse(hash);
  for (const p of [input, artifact, receipt]) absolute.parse(p);
  if (existsSync(artifact) || existsSync(receipt))
    throw new Error('Migration packaging outputs must be absent');
  for (const p of [artifact, receipt]) {
    const parent = dirname(p),
      s = lstatSync(parent);
    if (
      !s.isDirectory() ||
      s.isSymbolicLink() ||
      realpathSync(parent) !== parent
    )
      throw new Error('Canonical output parents required');
  }
  if (inside(artifact, input) || inside(artifact, receipt))
    throw new Error('Migration packaging sidecars must stay outside artifact');
  const job = jobSchema.parse(
    JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(read(input, hash))
    )
  );
  if (
    job.target.platform !== process.platform ||
    job.target.arch !== process.arch
  )
    throw new Error('Migration packaging platform mismatch');
  if (job.trace.warnings.length)
    throw new Error('Warned migration trace refused');
  for (const root of [
    job.compiledDirectory,
    job.assetsDirectory,
    job.projectManifest.directory,
    job.dependencyInstall.projectRoot,
    job.dependencyInstall.dependencyRoot,
  ])
    if (inside(root, artifact) || inside(artifact, root))
      throw new Error('Migration packaging output overlaps source');
  const trace = createRuntimeTraceProjector({
      roots: job.trace.roots,
      aliases: job.trace.aliases,
    }).project({
      sourceTracePath: job.trace.sourceTracePath,
      artifactTracePath: 'operator.nft.json',
      traceBytes: read(job.trace.tracePath, job.trace.traceSha256),
      traceSha256: job.trace.traceSha256,
      warnings: job.trace.warnings,
    }),
    snapshot = captureInstalledDependencySnapshot({
      projectRoot: job.dependencyInstall.projectRoot,
      dependencyRoot: job.dependencyInstall.dependencyRoot,
      mode: 'build',
    });
  if (snapshot.manifest.digest !== job.dependencyInstall.snapshotDigest)
    throw new Error('Migration dependency snapshot changed');
  const requests = [
      ...new Set(
        trace.files
          .filter((f) => f.path.startsWith('node_modules/'))
          .map((f) => f.path.slice('node_modules/'.length))
      ),
    ].sort(),
    selection = captureInstalledDependencySelection(snapshot.proof, requests);
  const manifest = materializeMigrationOperatorArtifact({
    targetDirectory: artifact,
    profile: job.profile,
    sourceRevision: job.sourceRevision,
    sourceManifestSha256: job.sourceManifestSha256,
    compilation: job.compilation,
    compiledDirectory: job.compiledDirectory,
    assetsDirectory: job.assetsDirectory,
    assets: job.assets,
    projectManifest: job.projectManifest,
    dependencySelection: selection,
    trace,
  });
  writeFileSync(
    receipt,
    JSON.stringify(
      {
        formatVersion: 1,
        kind: 'migration-operator-package-receipt',
        inputSha256: hash,
        manifest,
        staticExactInventoryPassed: true,
        sqlExecuted: false,
        nativeAcceptanceRequired: true,
        deployableArtifact: false,
      },
      null,
      2
    ) + '\n',
    { flag: 'wx' }
  );
  print(
    JSON.stringify({
      profile: job.profile.name,
      artifact,
      receipt,
      files: manifest.files.length,
      digest: manifest.digest,
      sqlExecuted: false,
    })
  );
}
