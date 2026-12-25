import { sourceVerificationEnvironment } from './module-profile';
import type { ResolvedSourceProfile } from './module-profile';
import { MAX_RUNTIME_ENTRY_OUTPUTS } from './runtime-entry-limits';
import { runtimeEntryReportSchema } from './runtime-entry-report';
import { assertSnapshotPath } from './source-snapshot';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { z } from 'zod';

export interface LocalPreviewRuntimeEntryOptions {
  compilerExecutable: string;
  compilerSha256: string;
  profile: ResolvedSourceProfile;
}
const execute = promisify(execFile),
  sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const moduleId = z
  .string()
  .max(80)
  .regex(/^core-[a-z0-9]+(?:-[a-z0-9]+)*$/);
const profileSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    modules: z.array(moduleId).min(1).max(128),
    omittedModules: z.array(moduleId).max(128),
    omittedProjectFiles: z.array(z.string().min(1).max(2048)).max(16384),
  })
  .strict();
export function localPreviewRuntimeEntryOption(
  value: LocalPreviewRuntimeEntryOptions | undefined,
  compiledRuntime: boolean
): LocalPreviewRuntimeEntryOptions | undefined {
  if (value === undefined) return undefined;
  if (!compiledRuntime)
    throw new Error(
      'Retained runtime entry requires explicit compiled runtime mode'
    );
  const checked = z
    .object({
      compilerExecutable: z.string().min(1).max(4096),
      compilerSha256: z.string().regex(/^[a-f0-9]{64}$/),
      profile: profileSchema,
    })
    .strict()
    .parse(value);
  if (!path.isAbsolute(checked.compilerExecutable))
    throw new Error('Runtime compiler must be absolute');
  const ids = [...checked.profile.modules, ...checked.profile.omittedModules];
  if (new Set(ids).size !== ids.length)
    throw new Error('Ambiguous runtime source profile');
  for (const file of checked.profile.omittedProjectFiles) {
    assertSnapshotPath(file);
    if (!file.startsWith('src/'))
      throw new Error('Omitted runtime project file must be in src');
  }
  return checked;
}
function compilerBytes(file: string) {
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size > 256 * 1024 * 1024 ||
    realpathSync(file) !== path.resolve(file)
  )
    throw new Error('Invalid runtime compiler executable');
  return readFileSync(file);
}
/** Compile only an owned copied preview before Next writes its output; no application, provider or DB is started here. */
export async function retainLocalPreviewRuntimeEntry(input: {
  root: string;
  artifacts: string;
  revision: string;
  sourceManifestSha256: string;
  options: LocalPreviewRuntimeEntryOptions;
  entry?: 'migration';
}): Promise<{
  compilerSha256: string;
  receiptSha256: string;
  sourceSha256: string;
  emittedFiles: number;
  emittedBytes: number;
  dependencyClosureVerified: false;
}> {
  const capture = localPreviewRuntimeCaptureNames(input.entry);
  const options = localPreviewRuntimeEntryOption(input.options, true);
  if (!options) throw new Error('Runtime compiler configuration missing');
  for (const directory of [input.root, input.artifacts])
    if (
      !path.isAbsolute(directory) ||
      realpathSync(directory) !== path.resolve(directory) ||
      lstatSync(directory).isSymbolicLink() ||
      !lstatSync(directory).isDirectory()
    )
      throw new Error('Runtime capture roots must be canonical');
  const relative = path.relative(input.artifacts, input.root);
  if (!/^application-source-[a-zA-Z0-9]+[\\/]app$/.test(relative))
    throw new Error('Runtime capture requires the owned preview source copy');
  if (
    !/^[a-f0-9]{40,64}$/.test(input.revision) ||
    !/^[a-f0-9]{64}$/.test(input.sourceManifestSha256)
  )
    throw new Error('Invalid runtime source evidence');
  const manifest = path.join(input.root, 'indigo-source-manifest.json');
  if (
    lstatSync(manifest).isSymbolicLink() ||
    !lstatSync(manifest).isFile() ||
    lstatSync(manifest).size > 32 * 1024 * 1024 ||
    sha(readFileSync(manifest)) !== input.sourceManifestSha256
  )
    throw new Error('Runtime source manifest mismatch');
  if (sha(compilerBytes(options.compilerExecutable)) !== options.compilerSha256)
    throw new Error('Runtime compiler hash mismatch');
  const output = path.join(input.artifacts, capture.output);
  if (existsSync(output))
    throw new Error('Retained runtime output must be absent');
  const cli = path.join(input.root, 'scripts', 'verify-runtime-entry.ts');
  if (
    lstatSync(cli).isSymbolicLink() ||
    !lstatSync(cli).isFile() ||
    realpathSync(cli) !== cli
  )
    throw new Error('Invalid copied runtime compiler CLI');
  const descriptor =
    JSON.stringify({
      formatVersion: 1,
      kind: 'source-verification-only',
      revision: input.revision,
      workingTree: true,
      profile: options.profile,
      sourceManifestSha256: input.sourceManifestSha256,
    }) + '\n';
  writeLocalPreviewRuntimeDescriptor(
    path.join(input.root, 'profile-verification.json'),
    descriptor,
    input.entry === 'migration'
  );
  let stdout: string, stderr: string;
  try {
    ({ stdout, stderr } = await execute(
      options.compilerExecutable,
      [
        '--no-env-file',
        '--no-install',
        'run',
        'scripts/verify-runtime-entry.ts',
        '--run',
        ...(input.entry === 'migration' ? ['--entry', 'migration'] : []),
        '--output',
        output,
      ],
      {
        cwd: input.root,
        env: sourceVerificationEnvironment(process.env),
        timeout: 180000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      }
    ));
  } catch (error) {
    writeFileSync(
      path.join(input.artifacts, capture.failure),
      JSON.stringify({
        kind: 'local-preview-runtime-entry-failure',
        detail:
          error instanceof Error
            ? error.message.slice(0, 4096)
            : 'Runtime compiler failed',
        deployableArtifact: false,
      }) + '\n',
      { flag: 'wx' }
    );
    throw new Error(
      'Isolated runtime entry compilation failed; inspect ' + capture.failure,
      { cause: error }
    );
  }
  if (stderr.trim())
    throw new Error('Isolated runtime compiler emitted diagnostics');
  if (sha(compilerBytes(options.compilerExecutable)) !== options.compilerSha256)
    throw new Error('Runtime compiler changed during execution');
  const fileSchema = z
    .object({
      path: z.string().min(1).max(2048),
      bytes: z
        .number()
        .int()
        .nonnegative()
        .max(128 * 1024 * 1024),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict();
  const receipt = z
    .object({
      runtimeEntry: runtimeEntryReportSchema.safeExtend({
        entrypoint: z.literal(capture.entrypoint),
        profile: z.literal(options.profile.name),
        splitChunks: z.literal(true),
      }),
      runtimeEntryArtifact: z.object({
        formatVersion: z.literal(1),
        kind: z.literal('verified-runtime-entry-files'),
        files: z.array(fileSchema).min(1).max(MAX_RUNTIME_ENTRY_OUTPUTS),
        runtimeStarted: z.literal(false),
        dependencyClosureVerified: z.literal(false),
        deployableArtifact: z.literal(false),
        compilation: z.unknown(),
      }),
      bunVersion: z.string().min(1).max(64),
      revision: z.literal(input.revision),
      workingTree: z.literal(true),
      sourceManifestSha256: z.literal(input.sourceManifestSha256),
    })
    .strict()
    .parse(JSON.parse(stdout) as unknown);
  if (
    !isDeepStrictEqual(
      receipt.runtimeEntryArtifact.compilation,
      receipt.runtimeEntry
    ) ||
    !isDeepStrictEqual(
      receipt.runtimeEntryArtifact.files,
      receipt.runtimeEntry.outputs
    )
  )
    throw new Error('Runtime entry receipt disagreement');
  const expected = new Set<string>();
  let emittedBytes = 0;
  for (const file of receipt.runtimeEntry.outputs) {
    assertSnapshotPath(file.path);
    if (!file.path.endsWith('.js') || expected.has(file.path.toLowerCase()))
      throw new Error('Invalid retained runtime output inventory');
    expected.add(file.path.toLowerCase());
    emittedBytes += file.bytes;
    if (emittedBytes > 128 * 1024 * 1024)
      throw new Error('Retained runtime output byte limit exceeded');
    const absolute = path.join(output, file.path),
      stat = lstatSync(absolute);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      realpathSync(absolute) !== absolute ||
      stat.size !== file.bytes ||
      sha(readFileSync(absolute)) !== file.sha256
    )
      throw new Error('Retained runtime file mismatch');
  }
  let visited = 0;
  const expectedDirectories = new Set(['']);
  for (const file of receipt.runtimeEntry.outputs) {
    const parts = file.path.split('/');
    for (let i = 1; i < parts.length; i++)
      expectedDirectories.add(parts.slice(0, i).join('/'));
  }
  function inspect(local: string, depth: number): void {
    if (depth > 128 || ++visited > 32768)
      throw new Error('Retained runtime directory limit exceeded');
    const file = path.join(output, local),
      stat = lstatSync(file);
    if (stat.isSymbolicLink() || realpathSync(file) !== file)
      throw new Error('Redirected retained runtime output');
    if (stat.isDirectory()) {
      if (!expectedDirectories.has(local))
        throw new Error('Unexpected retained runtime directory');
      for (const name of readdirSync(file))
        inspect(local ? local + '/' + name : name, depth + 1);
    } else if (!stat.isFile() || !expected.has(local.toLowerCase()))
      throw new Error('Unexpected retained runtime output file');
  }
  inspect('', 0);
  const bytes = Buffer.from(stdout.trim() + '\n');
  writeFileSync(path.join(input.artifacts, capture.receipt), bytes, {
    flag: 'wx',
  });
  return Object.freeze({
    compilerSha256: options.compilerSha256,
    receiptSha256: sha(bytes),
    sourceSha256: receipt.runtimeEntry.sourceSha256,
    emittedFiles: expected.size,
    emittedBytes,
    dependencyClosureVerified: false as const,
  });
}

export function localPreviewMigrationEntryOption(
  value: boolean | undefined,
  runtime: LocalPreviewRuntimeEntryOptions | undefined
): boolean {
  if (value !== undefined && typeof value !== 'boolean')
    throw new Error('Migration capture must be an explicit boolean');
  if (value === true && !runtime)
    throw new Error(
      'Migration capture requires a verified server compiler configuration'
    );
  return value === true;
}
export function localPreviewRuntimeCaptureNames(entry: unknown): {
  entrypoint: 'server.ts' | 'src/scripts/migrate.ts';
  output: string;
  receipt: string;
  failure: string;
} {
  if (entry === undefined)
    return {
      entrypoint: 'server.ts',
      output: 'compiled-server',
      receipt: 'runtime-entry.json',
      failure: 'runtime-entry-failure.json',
    };
  if (entry === 'migration')
    return {
      entrypoint: 'src/scripts/migrate.ts',
      output: 'compiled-operator',
      receipt: 'operator-runtime-entry.json',
      failure: 'operator-runtime-entry-failure.json',
    };
  throw new Error('Unknown local preview runtime entry');
}
export function writeLocalPreviewRuntimeDescriptor(
  file: string,
  text: string,
  reuse: boolean
): void {
  if (!reuse) {
    writeFileSync(file, text, { flag: 'wx' });
    return;
  }
  const stat = lstatSync(file);
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size > 32768 ||
    realpathSync(file) !== path.resolve(file) ||
    readFileSync(file, 'utf8') !== text
  )
    throw new Error(
      'Migration capture source descriptor must equal the verified server descriptor'
    );
}

/** Stage only independently verified bytes in the owned preview. Never overwrite source. */
export function stagePreviewEntry(input: {
  root: string;
  artifacts: string;
  receiptSha256: string;
  sourceSha256: string;
  entry: 'server' | 'migration';
}): string {
  const { root, artifacts } = input;
  const names = localPreviewRuntimeCaptureNames(
    input.entry === 'migration' ? 'migration' : undefined
  );
  if (
    !/^application-source-[a-zA-Z0-9]+[\\/]app$/.test(
      path.relative(artifacts, root)
    ) ||
    realpathSync(artifacts) !== artifacts ||
    realpathSync(root) !== root
  )
    throw new Error('Expected the owned preview source');
  function read(file: string, limit: number, digest: string) {
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > limit ||
      realpathSync(file) !== file
    )
      throw new Error('Unsafe retained input');
    const bytes = readFileSync(file);
    if (bytes.length !== stat.size || sha(bytes) !== digest)
      throw new Error('Changed retained input');
    return bytes;
  }
  const raw = read(
    path.join(artifacts, names.receipt),
    4 * 1024 * 1024,
    input.receiptSha256
  );
  const report = z
    .object({ runtimeEntry: runtimeEntryReportSchema })
    .parse(JSON.parse(raw.toString('utf8'))).runtimeEntry;
  if (
    report.sourceSha256 !== input.sourceSha256 ||
    report.entrypoint !== names.entrypoint ||
    !report.splitChunks
  )
    throw new Error('Mismatched preview compilation');
  const entry =
    input.entry === 'migration' ? 'src/scripts/migrate.js' : 'server.js';
  const payload = new Map<string, Buffer>();
  let size = 0;
  for (const f of report.outputs) {
    assertSnapshotPath(f.path);
    // No subdirectories on the server. The operator may use its source-relative entry.
    if (
      (f.path !== entry && !/^[a-zA-Z0-9_.-]+\.js$/.test(f.path)) ||
      payload.has(f.path) ||
      (size += f.bytes) > 128 * 1024 * 1024
    )
      throw new Error('Unexpected compiled preview path or size');
    const dest = path.join(root, f.path);
    if (
      realpathSync(path.dirname(dest)) !== path.dirname(dest) ||
      existsSync(dest)
    )
      throw new Error('Compiled preview collision');
    payload.set(
      f.path,
      read(path.join(artifacts, names.output, f.path), f.bytes, f.sha256)
    );
  }
  if (!payload.has(entry)) throw new Error('Missing compiled preview entry');
  for (const [file, bytes] of payload)
    writeFileSync(path.join(root, file), bytes, { flag: 'wx' });
  return entry;
}
