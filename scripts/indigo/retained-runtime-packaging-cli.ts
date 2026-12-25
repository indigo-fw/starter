import { prepareRetainedRuntimeStage } from './retained-runtime-stage';
import { parseRuntimeArtifactPolicy } from './runtime-artifact';
import { materializeRuntimeArtifactAssembly } from './runtime-artifact-assembly';
import type { RuntimeEntryReport } from './runtime-entry';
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
    .refine((p) => isAbsolute(p) && p === resolve(p));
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

const root = z
  .object({
    sourceDirectory: absolute,
    artifactDirectory: z.string().max(2048),
    files: z.array(file).max(100000),
    directories: z.array(local).max(10000).optional(),
  })
  .strict();
const jobSchema = z
  .object({
    formatVersion: z.literal(1),
    kind: z.literal('retained-runtime-package-job'),
    target: z
      .object({
        platform: z.string().min(1).max(32),
        arch: z.string().min(1).max(32),
      })
      .strict(),
    policy: z.unknown(),
    compilation: runtimeEntryReportSchema.safeExtend({
      entrypoint: z.literal('server.ts'),
    }),
    files: z
      .array(z.object({ sourcePath: absolute, file }).strict())
      .min(1)
      .max(100000),
    roots: z.array(root).min(1).max(16),
    aliases: z
      .array(z.object({ sourcePath: absolute, file }).strict())
      .max(128)
      .optional(),
    projections: z
      .array(
        z
          .object({
            sourceTracePath: absolute,
            artifactTracePath: local,
            tracePath: absolute,
            traceSha256: digest,
            warnings: z.array(z.string().max(32768)).max(2000).optional(),
          })
          .strict()
      )
      .min(1)
      .max(1024),
  })
  .strict();
function read(p: string, expected: string) {
  const s = lstatSync(p);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    realpathSync(p) !== resolve(p) ||
    s.size > 32 * 1024 * 1024
  )
    throw new Error('Packaging input must be a bounded canonical regular file');
  const b = readFileSync(p);
  if (
    b.length !== s.size ||
    createHash('sha256').update(b).digest('hex') !== expected
  )
    throw new Error('Packaging input hash mismatch');
  return b;
}
function within(root: string, p: string) {
  const rel = relative(root, p);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
  );
}
/** An explicit hash-pinned local copy command. No network, build, app, DB, provider, Git or deployment execution. */
export function runRetainedRuntimePackagingCli(
  argv: readonly string[],
  print: (text: string) => void
): void {
  if (argv.length === 1 && argv[0] === '--help') {
    print(
      'Usage: bun scripts/package-retained-runtime.ts --input JOB_JSON --input-sha256 SHA256 --staging NEW_ABSOLUTE_DIR --artifact NEW_ABSOLUTE_DIR --receipt NEW_ABSOLUTE_JSON'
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
      ![
        '--input',
        '--input-sha256',
        '--staging',
        '--artifact',
        '--receipt',
      ].includes(key) ||
      !value ||
      value.startsWith('--') ||
      values.has(key)
    )
      throw new Error('Invalid retained packaging arguments; use --help');
    values.set(key, value);
  }
  const input = values.get('--input'),
    sha = values.get('--input-sha256'),
    stage = values.get('--staging'),
    artifact = values.get('--artifact'),
    receipt = values.get('--receipt');
  if (!input || !sha || !stage || !artifact || !receipt)
    throw new Error('All packaging arguments are required');
  digest.parse(sha);
  for (const p of [input, stage, artifact, receipt]) absolute.parse(p);
  if ([stage, artifact, receipt].some((p) => existsSync(p)))
    throw new Error('Packaging outputs must be absent');
  for (const p of [stage, artifact, receipt]) {
    const parent = dirname(p);
    if (
      realpathSync(parent) !== parent ||
      !lstatSync(parent).isDirectory() ||
      lstatSync(parent).isSymbolicLink()
    )
      throw new Error('Packaging output parents must be canonical directories');
  }
  if (
    within(stage, artifact) ||
    within(artifact, stage) ||
    [input, receipt].some((p) => within(stage, p) || within(artifact, p))
  )
    throw new Error(
      'Packaging artifacts, stages and sidecars must not overlap'
    );
  const job = jobSchema.parse(
    JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(read(input, sha))
    )
  );
  if (
    job.target.platform !== process.platform ||
    job.target.arch !== process.arch
  )
    throw new Error(
      'Runtime packaging target does not match this dependency platform'
    );
  const policy = parseRuntimeArtifactPolicy(job.policy),
    compilation: RuntimeEntryReport = job.compilation,
    projector = createRuntimeTraceProjector({
      roots: job.roots,
      aliases: job.aliases,
    }),
    projections = job.projections.map((p) =>
      projector.project({
        sourceTracePath: p.sourceTracePath,
        artifactTracePath: p.artifactTracePath,
        traceBytes: read(p.tracePath, p.traceSha256),
        traceSha256: p.traceSha256,
        warnings: p.warnings,
      })
    );
  const prepared = prepareRetainedRuntimeStage({
      stagingDirectory: stage,
      policy,
      compilation,
      files: job.files,
      projections,
    }),
    manifest = materializeRuntimeArtifactAssembly(prepared.assembly, artifact);
  writeFileSync(
    receipt,
    JSON.stringify(
      {
        formatVersion: 1,
        kind: 'retained-runtime-package-receipt',
        inputSha256: sha,
        target: job.target,
        policy,
        manifest,
        stagingFiles: prepared.files,
        stagingBytes: prepared.bytes,
        staticInspectorVerified: true,
        runtimeStarted: false,
        deployableArtifact: false,
      },
      null,
      2
    ) + '\n',
    { flag: 'wx' }
  );
  print(
    JSON.stringify({
      profile: policy.profile,
      artifact,
      receipt,
      files: manifest.files.length,
      digest: manifest.digest,
      staticInspectorVerified: true,
      runtimeStarted: false,
    })
  );
}
