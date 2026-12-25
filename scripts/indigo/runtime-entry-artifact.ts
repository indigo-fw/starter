import {
  MAX_RUNTIME_ENTRY_OUTPUTS,
  type RuntimeEntryReport,
  verifyRuntimeEntry,
} from './runtime-entry';
import { assertSnapshotPath } from './source-snapshot';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const key: unique symbol = Symbol('verified-runtime-entry-artifact');
export interface RuntimeEntryArtifact {
  readonly [key]: true;
}
export interface RuntimeEntryArtifactReceipt {
  formatVersion: 1;
  kind: 'verified-runtime-entry-files';
  compilation: RuntimeEntryReport;
  files: RuntimeEntryReport['outputs'];
  runtimeStarted: false;
  dependencyClosureVerified: false;
  deployableArtifact: false;
}
interface Capture {
  root: string;
  report: RuntimeEntryReport;
  files: readonly { path: string; bytes: Buffer }[];
}
const captures = new WeakMap<RuntimeEntryArtifact, Capture>();
const incomplete = '.runtime-artifact-incomplete';
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function captured(proof: RuntimeEntryArtifact) {
  const value = captures.get(proof);
  if (!value) throw new Error('Unverified runtime entry artifact');
  return value;
}
function canonicalDirectory(input: string) {
  const root = resolve(input),
    stat = lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    realpathSync(root) !== root
  )
    throw new Error('Runtime entry output parent must be canonical');
  return root;
}
function within(root: string, file: string) {
  const rel = relative(root, file);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
  );
}
/** Retain copies of only the exact output bytes accepted by the existing source-profile verifier. */
export async function captureRuntimeEntryArtifact(
  input: Parameters<typeof verifyRuntimeEntry>[0]
): Promise<RuntimeEntryArtifact> {
  const root = realpathSync(input.root),
    outputs = new Map<string, Buffer>();
  let capturedBytes = 0;
  const report = await verifyRuntimeEntry({
    ...input,
    splitChunks: true,
    discardEmptyCompilerFacades: true,
    build: async (config) => {
      const result = await input.build(config);
      if (result.outputs.length > MAX_RUNTIME_ENTRY_OUTPUTS)
        throw new Error('Runtime artifact output limit exceeded');
      return {
        ...result,
        outputs: result.outputs.map((output) => ({
          path: output.path,
          arrayBuffer: async () => {
            const raw = await output.arrayBuffer();
            if (
              raw.byteLength > 128 * 1024 * 1024 ||
              (capturedBytes += raw.byteLength) > 128 * 1024 * 1024
            )
              throw new Error('Runtime artifact output byte limit exceeded');
            const bytes = Buffer.from(new Uint8Array(raw));
            const local = relative(root, resolve(root, output.path))
              .split(sep)
              .join('/');
            assertSnapshotPath(local);
            const previous = outputs.get(local);
            if (previous && !previous.equals(bytes))
              throw new Error('Runtime compiler output changed during capture');
            outputs.set(local, bytes);
            // The verifier receives its own copy; the compiler cannot mutate the retained payload later.
            return Uint8Array.from(bytes).buffer;
          },
        })),
      };
    },
  });
  for (const discarded of report.discardedCompilerFacades) {
    const bytes = outputs.get(discarded.path);
    if (
      !bytes ||
      bytes.length !== discarded.bytes ||
      sha(bytes) !== discarded.sha256
    )
      throw new Error('Discarded compiler facade hash mismatch');
    outputs.delete(discarded.path);
  }
  if (outputs.size !== report.outputs.length)
    throw new Error('Verified runtime output inventory mismatch');
  const files = report.outputs.map((file) => {
    const bytes = outputs.get(file.path);
    if (!bytes || bytes.length !== file.bytes || sha(bytes) !== file.sha256)
      throw new Error('Verified runtime output hash mismatch');
    return { path: file.path, bytes };
  });
  const proof: RuntimeEntryArtifact = Object.freeze({ [key]: true as const });
  captures.set(proof, { root, report: structuredClone(report), files });
  return proof;
}
export function runtimeEntryArtifactReceipt(
  proof: RuntimeEntryArtifact
): RuntimeEntryArtifactReceipt {
  const { report } = captured(proof);
  return {
    formatVersion: 1,
    kind: 'verified-runtime-entry-files',
    compilation: structuredClone(report),
    files: structuredClone(report.outputs),
    runtimeStarted: false,
    dependencyClosureVerified: false,
    deployableArtifact: false,
  };
}
/** Write verified emitted code into a new external directory; does not start it or infer dependency/asset closure. */
export function materializeRuntimeEntryArtifact(
  proof: RuntimeEntryArtifact,
  targetDirectory: string
): RuntimeEntryArtifactReceipt {
  const value = captured(proof),
    target = resolve(targetDirectory),
    parent = canonicalDirectory(dirname(target));
  assertSnapshotPath(relative(parent, target));
  if (within(value.root, target) || within(target, value.root))
    throw new Error('Runtime entry output must not overlap its source');
  if (existsSync(target))
    throw new Error('Runtime entry output already exists');
  mkdirSync(target);
  canonicalDirectory(target);
  const marker = join(target, incomplete);
  const mark = () =>
    writeFileSync(
      marker,
      'Incomplete compiled entry. Do not run or distribute.\n',
      { flag: 'wx' }
    );
  mark();
  try {
    for (const file of value.files) {
      canonicalDirectory(parent);
      canonicalDirectory(target);
      let folder = target;
      for (const segment of file.path.split('/').slice(0, -1)) {
        folder = join(folder, segment);
        if (!existsSync(folder)) mkdirSync(folder);
        canonicalDirectory(folder);
      }
      writeFileSync(join(target, file.path), file.bytes, {
        flag: 'wx',
        mode: 0o644,
      });
    }
    for (const file of value.files) {
      canonicalDirectory(parent);
      canonicalDirectory(target);
      const path = join(target, file.path),
        stat = lstatSync(path);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        realpathSync(path) !== path ||
        stat.size !== file.bytes.length ||
        sha(readFileSync(path)) !== sha(file.bytes)
      )
        throw new Error(
          'Materialized runtime output differs from verified bytes'
        );
    }
    unlinkSync(marker);
    return runtimeEntryArtifactReceipt(proof);
  } catch (error) {
    try {
      canonicalDirectory(target);
      if (!existsSync(marker)) mark();
    } catch {
      /* Preserve the original failure. */
    }
    throw error;
  }
}

export function parseRuntimeEntryOutputOption(
  args: readonly string[],
  profile: string | undefined,
  runtimeEntry: boolean
): { args: string[]; output: string | undefined } {
  const remaining = [...args],
    at = remaining.indexOf('--runtime-output');
  if (at < 0) return { args: remaining, output: undefined };
  const output = remaining[at + 1];
  if (
    !runtimeEntry ||
    !profile ||
    profile === '--all' ||
    !output ||
    output.length > 4096 ||
    !isAbsolute(output) ||
    remaining.lastIndexOf('--runtime-output') !== at
  )
    throw new Error(
      'Use one absolute --runtime-output directory with one profile and --runtime-entry'
    );
  remaining.splice(at, 2);
  return { args: remaining, output };
}

/** Both compilers run against one materialized profile. Neither starts the target. */
export function profileEntryChecks(
  args: readonly string[],
  profile: string | undefined
) {
  const remaining = [...args];
  function take(flag: string) {
    const at = remaining.indexOf(flag);
    if (at < 0) return false;
    if (at !== remaining.lastIndexOf(flag))
      throw new Error('Duplicate ' + flag);
    remaining.splice(at, 1);
    return true;
  }
  const server = take('--runtime-entry'),
    migration = take('--migration-entry');
  const runtime = parseRuntimeEntryOutputOption(remaining, profile, server);
  const rest = runtime.args;
  const at = rest.indexOf('--migration-output');
  let operator: string | undefined;
  if (at >= 0) {
    operator = rest[at + 1];
    if (
      !migration ||
      !profile ||
      profile === '--all' ||
      !operator ||
      operator.length > 4096 ||
      !isAbsolute(operator) ||
      rest.lastIndexOf('--migration-output') !== at
    )
      throw new Error(
        'Use one absolute --migration-output directory with one profile and --migration-entry'
      );
    rest.splice(at, 2);
    if (
      runtime.output &&
      (within(runtime.output, operator) || within(operator, runtime.output))
    )
      throw new Error(
        'Server and migration output directories must be separate'
      );
  }
  const checks: string[][] = [];
  if (server) checks.push(runtime.output ? ['--output', runtime.output] : []);
  if (migration)
    checks.push([
      '--entry',
      'migration',
      ...(operator ? ['--output', operator] : []),
    ]);
  return { args: rest, checks };
}
