import {
  type RuntimeArtifactManifest,
  type RuntimeArtifactPolicy,
  inspectRuntimeArtifact,
  parseRuntimeArtifactPolicy,
} from './runtime-artifact';
import { assertSnapshotPath } from './source-snapshot';
import { createHash } from 'node:crypto';
import {
  type Stats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { z } from 'zod';

const key: unique symbol = Symbol('runtime-artifact-assembly');
export interface RuntimeArtifactAssembly {
  readonly [key]: true;
}
interface File {
  path: string;
  bytes: number;
  sha256: string;
  executable: boolean;
  stamp: string;
}
export interface RuntimeArtifactAssemblyManifest {
  readonly formatVersion: 1;
  readonly kind: 'runtime-artifact-assembly-inputs';
  readonly policySha256: string;
  readonly directories: readonly { readonly path: string }[];
  readonly files: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly executable: boolean;
  }[];
  readonly digest: string;
}
interface Capture {
  source: string;
  policy: RuntimeArtifactPolicy;
  files: readonly File[];
  directories: readonly { path: string; stamp: string }[];
  manifest: RuntimeArtifactAssemblyManifest;
}
const captures = new WeakMap<RuntimeArtifactAssembly, Capture>();
const maxFileBytes = 128 * 1024 * 1024;
const maxBytes = 2 * 1024 * 1024 * 1024;
const incomplete = '.runtime-artifact-incomplete';
const traceSchema = z
  .object({
    version: z.literal(1),
    files: z.array(z.string().min(1).max(4096)).max(100000),
  })
  .strict();
const sha = (data: string | Buffer) =>
  createHash('sha256').update(data).digest('hex');
function within(root: string, candidate: string) {
  const path = relative(root, candidate);
  return (
    path === '' ||
    (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
  );
}
function stamp(value: Stats) {
  return [
    value.dev,
    value.ino,
    value.size,
    value.mode,
    value.mtimeMs,
    value.ctimeMs,
  ].join(':');
}
function directory(path: string) {
  const absolute = resolve(path);
  const value = lstatSync(absolute);
  if (
    !value.isDirectory() ||
    value.isSymbolicLink() ||
    realpathSync(absolute) !== absolute
  )
    throw new Error('Assembly directories must be canonical and unredirected');
  return absolute;
}
function regular(root: string, path: string) {
  assertSnapshotPath(path);
  directory(root);
  let cursor = root;
  const parts = path.split('/');
  if (parts.length > 128) throw new Error('Assembly ancestry limit exceeded');
  for (const part of parts.slice(0, -1)) {
    cursor = join(cursor, part);
    directory(cursor);
  }
  const absolute = join(root, path),
    value = lstatSync(absolute);
  if (
    !value.isFile() ||
    value.isSymbolicLink() ||
    realpathSync(absolute) !== absolute ||
    value.size > maxFileBytes
  )
    throw new Error(
      'Assembly input must be a bounded unredirected regular file: ' + path
    );
  return value;
}
function directoryReference(root: string, local: string): Stats {
  assertSnapshotPath(local);
  let current = root;
  const parts = local.split('/');
  if (parts.length > 128) throw new Error('Assembly ancestry limit exceeded');
  directory(root);
  for (const part of parts) {
    current = join(current, part);
    directory(current);
  }
  return lstatSync(current);
}
function read(root: string, file: Pick<File, 'path' | 'stamp'>) {
  if (stamp(regular(root, file.path)) !== file.stamp)
    throw new Error('Assembly input changed: ' + file.path);
  const fd = openSync(
    join(root, file.path),
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  );
  try {
    if (stamp(fstatSync(fd)) !== file.stamp)
      throw new Error('Assembly input changed: ' + file.path);
    const bytes = readFileSync(fd);
    if (
      stamp(fstatSync(fd)) !== file.stamp ||
      stamp(regular(root, file.path)) !== file.stamp
    )
      throw new Error('Assembly input changed: ' + file.path);
    return bytes;
  } finally {
    closeSync(fd);
  }
}
function permitted(path: string, policy: RuntimeArtifactPolicy) {
  assertSnapshotPath(path);
  const lower = path.toLowerCase(),
    parts = lower.split('/');
  const app = policy.appDirectory === '.' ? '' : policy.appDirectory + '/';
  const dist = (app + policy.distDirectory).toLowerCase() + '/';
  if (
    parts.some(
      (part) =>
        part.startsWith('.env') ||
        [
          '.aws',
          '.ssh',
          '.agents',
          '.codex',
          '.claude',
          '.mcp.json',
          '.private-storage',
          'private-storage',
          incomplete,
        ].includes(part)
    ) ||
    lower.startsWith(dist + 'cache/') ||
    lower.startsWith(dist + 'dev/') ||
    lower.startsWith(dist + 'static/development/') ||
    lower === (app + 'public/uploads').toLowerCase() ||
    lower === (app + 'uploads').toLowerCase() ||
    lower === (app + policy.distDirectory + '/cache').toLowerCase() ||
    lower.startsWith((app + 'public/uploads/').toLowerCase()) ||
    lower.startsWith((app + 'uploads/').toLowerCase()) ||
    /\.(?:zip|tgz|tar|gz|bz2|7z)$/.test(lower)
  )
    throw new Error('Private or build-only assembly input refused: ' + path);
  if (
    (lower.startsWith(dist + 'static/') ||
      lower.startsWith((app + 'public/').toLowerCase())) &&
    /\.(?:map|ts|tsx|md|mdx|sql|po)$/.test(lower)
  )
    throw new Error('Public source/debug assembly input refused: ' + path);
  if (
    parts.some((part) => policy.omittedModules.includes(part)) ||
    policy.omittedProjectFiles.some(
      (file) =>
        lower === file.toLowerCase() || lower.endsWith('/' + file.toLowerCase())
    )
  )
    throw new Error('Omitted assembly input refused: ' + path);
  for (const name of policy.forbiddenPackages)
    if (('/' + lower).includes('/node_modules/' + name.toLowerCase() + '/'))
      throw new Error('Forbidden assembly dependency refused: ' + path);
}
function captured(proof: RuntimeArtifactAssembly) {
  const value = captures.get(proof);
  if (!value) throw new Error('Unverified runtime assembly plan');
  return value;
}
/** Capture an explicit build-file selection and its complete NFT closure without writes or execution. */
export function captureRuntimeArtifactAssembly(input: {
  sourceDirectory: string;
  policy: unknown;
  files: readonly string[];
}): RuntimeArtifactAssembly {
  const source = directory(input.sourceDirectory),
    policy = parseRuntimeArtifactPolicy(input.policy);
  if (
    !Array.isArray(input.files) ||
    input.files.length < 1 ||
    input.files.length > 100000
  )
    throw new Error('A bounded nonempty assembly selection is required');
  const seen = new Map<string, string>(),
    queue: { path: string; traceReference: boolean }[] = [],
    files: File[] = [],
    directories: { path: string; stamp: string }[] = [];
  function select(path: string, traceReference = false) {
    if (typeof path !== 'string' || path.length > 2048)
      throw new Error('Invalid assembly path');
    permitted(path, policy);
    const previous = seen.get(path.toLowerCase());
    if (previous && previous !== path)
      throw new Error('Case-colliding assembly input');
    if (previous) return;
    if (seen.size >= 100000) throw new Error('Assembly file limit exceeded');
    seen.set(path.toLowerCase(), path);
    queue.push({ path, traceReference });
  }
  for (const file of input.files) select(file);
  let bytes = 0,
    references = 0;
  for (let at = 0; at < queue.length; at++) {
    const queued = queue[at];
    if (!queued) throw new Error('Missing queued assembly input');
    const { path, traceReference } = queued;
    if (traceReference && lstatSync(join(source, path)).isDirectory()) {
      directories.push({
        path,
        stamp: stamp(directoryReference(source, path)),
      });
      continue;
    }
    const value = regular(source, path);
    if ((bytes += value.size) > maxBytes)
      throw new Error('Assembly byte limit exceeded');
    const file = {
      path,
      bytes: value.size,
      sha256: '',
      executable: Boolean(value.mode & 0o111),
      stamp: stamp(value),
    };
    const data = read(source, file);
    file.sha256 = sha(data);
    files.push(file);
    if (!path.endsWith('.nft.json')) continue;
    if (data.length > 32 * 1024 * 1024)
      throw new Error('Assembly trace limit exceeded');
    const trace = traceSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
    );
    for (const reference of trace.files) {
      if (++references > 5000000)
        throw new Error('Assembly trace reference limit exceeded');
      const ref = reference.replaceAll('\\', '/');
      if (isAbsolute(ref) || /^[a-zA-Z]:|[\x00-\x1f]/.test(ref))
        throw new Error('Unsafe assembly trace path');
      select(posix.normalize(posix.join(posix.dirname(path), ref)), true);
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  directories.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const result = {
    formatVersion: 1 as const,
    kind: 'runtime-artifact-assembly-inputs' as const,
    policySha256: sha(JSON.stringify(policy)),
    directories: Object.freeze(
      directories.map(({ path }) => Object.freeze({ path }))
    ),
    files: Object.freeze(
      files.map(({ path, bytes, sha256, executable }) =>
        Object.freeze({ path, bytes, sha256, executable })
      )
    ),
  };
  const manifest = Object.freeze({
    ...result,
    digest: sha(JSON.stringify(result)),
  });
  const proof: RuntimeArtifactAssembly = Object.freeze({
    [key]: true as const,
  });
  captures.set(proof, { source, policy, files, directories, manifest });
  return proof;
}
export function runtimeArtifactAssemblyManifest(
  proof: RuntimeArtifactAssembly
): RuntimeArtifactAssemblyManifest {
  return captured(proof).manifest;
}
function assertUnchanged(value: Capture) {
  for (const ref of value.directories)
    if (stamp(directoryReference(value.source, ref.path)) !== ref.stamp)
      throw new Error('Assembly directory input changed: ' + ref.path);
  for (const file of value.files)
    if (sha(read(value.source, file)) !== file.sha256)
      throw new Error('Assembly input hash changed: ' + file.path);
}
/** Copy only a process-local captured selection into a new directory and apply the unchanged strict inspector. */
export function materializeRuntimeArtifactAssembly(
  proof: RuntimeArtifactAssembly,
  targetDirectory: string
): RuntimeArtifactManifest {
  const value = captured(proof),
    target = resolve(targetDirectory),
    parent = directory(dirname(target));
  assertSnapshotPath(relative(parent, target));
  if (within(value.source, target) || within(target, value.source))
    throw new Error('Assembly source and output must not overlap');
  if (existsSync(target)) throw new Error('Assembly output already exists');
  assertUnchanged(value);
  mkdirSync(target);
  const marker = join(target, incomplete);
  const markIncomplete = () =>
    writeFileSync(
      marker,
      'Incomplete runtime artifact. Do not run or distribute.\n',
      { flag: 'wx' }
    );
  markIncomplete();
  try {
    for (const ref of value.directories) {
      directory(parent);
      directory(target);
      let folder = target;
      for (const part of ref.path.split('/')) {
        folder = join(folder, part);
        if (!existsSync(folder)) mkdirSync(folder);
        directory(folder);
      }
    }
    for (const file of value.files) {
      const data = read(value.source, file);
      if (sha(data) !== file.sha256)
        throw new Error('Assembly input hash changed: ' + file.path);
      directory(parent);
      directory(target);
      let folder = target;
      for (const part of file.path.split('/').slice(0, -1)) {
        folder = join(folder, part);
        if (!existsSync(folder)) mkdirSync(folder);
        directory(folder);
      }
      writeFileSync(join(target, file.path), data, {
        flag: 'wx',
        mode: file.executable ? 0o755 : 0o644,
      });
    }
    assertUnchanged(value);
    directory(target);
    unlinkSync(marker);
    const manifest = inspectRuntimeArtifact(target, value.policy);
    const expected = value.files.map(({ path, bytes, sha256 }) => ({
      path,
      bytes,
      sha256,
    }));
    if (JSON.stringify(manifest.files) !== JSON.stringify(expected))
      throw new Error('Assembled artifact differs from captured inputs');
    return manifest;
  } catch (error) {
    // Never repair/delete a partial artifact or mask the original rejection.
    try {
      directory(target);
      if (!existsSync(marker)) markIncomplete();
    } catch {
      /* Preserve the original failure. */
    }
    throw error;
  }
}
