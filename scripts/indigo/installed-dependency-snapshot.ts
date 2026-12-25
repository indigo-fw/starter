import { isDependencyNoticeFilename } from './dependency-notices';
import { assertSnapshotPath } from './source-snapshot';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { copyFile as copyFileAsync } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { z } from 'zod';

const key: unique symbol = Symbol('installed-dependency-snapshot');
export const MAX_INSTALLED_DEPENDENCY_FILE_BYTES = 256 * 1024 * 1024;
export const MAX_SELECTED_DEPENDENCY_FILE_BYTES = 128 * 1024 * 1024;
export interface InstalledDependencySnapshot {
  readonly [key]: true;
}
export interface DependencySnapshotManifest {
  readonly formatVersion: 1;
  readonly kind: 'installed-dependency-snapshot';
  readonly mode: 'runtime' | 'build';
  readonly projectManifestSha256: string;
  readonly locks: readonly { readonly path: string; readonly sha256: string }[];
  readonly packages: readonly {
    readonly path: string;
    readonly name: string;
    readonly version: string;
    readonly manifestSha256: string;
  }[];
  readonly edges: readonly {
    readonly from: string;
    readonly name: string;
    readonly range: string;
    readonly to: string | null;
    readonly optional: boolean;
  }[];
  readonly files: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
  readonly bytes: number;
  readonly digest: string;
}
interface CapturedFile {
  source: string;
  path: string;
  bytes: number;
  sha256: string;
}
interface Package {
  directory: string;
  name: string;
  version: string;
  manifestSha256: string;
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  peerDependenciesMeta: Record<string, { optional?: boolean }>;
  files: readonly (Omit<CapturedFile, 'path'> & { local: string })[];
}
interface Mount {
  path: string;
  pkg: Package;
}
interface Capture {
  projectRoot: string;
  dependencyRoot: string;
  projectManifest: string;
  locks: readonly { path: string; sha256: string }[];
  packages: readonly Package[];
  files: readonly CapturedFile[];
  manifest: DependencySnapshotManifest;
  resolutions: readonly {
    from: string | null;
    name: string;
    directory: string | null;
  }[];
}
const captures = new WeakMap<InstalledDependencySnapshot, Capture>();
const packageName = z
  .string()
  .min(1)
  .max(214)
  .regex(/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/);
const dependencyMap = z
  .record(packageName, z.string().min(1).max(4096))
  .refine((value) => Object.keys(value).length <= 2048);
const packageSchema = z
  .object({
    name: packageName,
    version: z.string().min(1).max(256),
    dependencies: dependencyMap.default({}),
    optionalDependencies: dependencyMap.default({}),
    peerDependencies: dependencyMap.default({}),
    peerDependenciesMeta: z
      .record(packageName, z.object({ optional: z.boolean().optional() }))
      .default({}),
    bundledDependencies: z
      .union([z.boolean(), z.array(packageName).max(2048)])
      .optional(),
    bundleDependencies: z
      .union([z.boolean(), z.array(packageName).max(2048)])
      .optional(),
  })
  .passthrough();
const projectSchema = z
  .object({
    dependencies: dependencyMap.default({}),
    optionalDependencies: dependencyMap.default({}),
    devDependencies: dependencyMap.default({}),
    overrides: z.record(z.string(), z.unknown()).optional(),
    resolutions: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
const require = createRequire(import.meta.url);
const semver: unknown = require('next/dist/compiled/semver');
function callable(value: unknown): value is (...values: unknown[]) => unknown {
  return typeof value === 'function';
}
function versionMatches(version: string, range: string): boolean {
  if (
    !semver ||
    typeof semver !== 'object' ||
    !('validRange' in semver) ||
    !callable(semver.validRange) ||
    !('satisfies' in semver) ||
    !callable(semver.satisfies)
  )
    throw new Error('Installed compiler semver support is unavailable');
  if (semver.validRange(range))
    return semver.satisfies(version, range) === true;
  // Published peer ranges can mix a dist-tag with semver OR branches. Only a complete matching semver branch proves compatibility.
  const alternatives = range.split('||').map((value) => value.trim());
  if (alternatives.length > 1 && alternatives.length <= 64)
    for (const alternative of alternatives)
      if (
        alternative &&
        semver.validRange(alternative) &&
        semver.satisfies(version, alternative) === true
      )
        return true;
  throw new Error(
    'Dependency snapshot requires a proven registry semver range'
  );
}
function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith('..' + path.sep) &&
      !path.isAbsolute(relative))
  );
}
function directory(input: string): string {
  if (
    typeof input !== 'string' ||
    !path.isAbsolute(input) ||
    input.length > 4096
  )
    throw new Error('Absolute dependency snapshot path required');
  const root = realpathSync(input);
  if (!lstatSync(root).isDirectory())
    throw new Error('Dependency snapshot root is not a directory');
  return root;
}
function hashFile(
  file: string,
  maxBytes = MAX_INSTALLED_DEPENDENCY_FILE_BYTES
): { bytes: number; sha256: string } {
  if (realpathSync(file) !== path.resolve(file))
    throw new Error('Redirected dependency file refused');
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes)
    throw new Error('Invalid dependency snapshot file');
  const fd = openSync(file, 'r');
  try {
    const opened = fstatSync(fd);
    if (
      opened.ino !== before.ino ||
      opened.dev !== before.dev ||
      opened.size !== before.size ||
      !opened.isFile()
    )
      throw new Error('Dependency snapshot file changed');
    const hash = createHash('sha256'),
      chunk = Buffer.alloc(Math.max(1, Math.min(before.size, 1024 * 1024)));
    let bytes = 0;
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (!n) break;
      bytes += n;
      if (bytes > maxBytes)
        throw new Error('Dependency snapshot file exceeds limit');
      hash.update(chunk.subarray(0, n));
    }
    const after = fstatSync(fd);
    if (
      bytes !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    )
      throw new Error('Dependency snapshot file changed');
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    closeSync(fd);
  }
}
function metadata(file: string) {
  const measured = hashFile(file, 2 * 1024 * 1024),
    bytes = readFileSync(file);
  if (createHash('sha256').update(bytes).digest('hex') !== measured.sha256)
    throw new Error('Dependency metadata changed');
  return {
    value: JSON.parse(bytes.toString('utf8')) as unknown,
    sha256: measured.sha256,
  };
}
function spec(name: string, range: string) {
  if (!range.startsWith('npm:')) return { name, range };
  const alias = range.slice(4),
    at = alias.lastIndexOf('@');
  if (at <= 0)
    throw new Error('Dependency alias requires an explicit version range');
  return {
    name: packageName.parse(alias.slice(0, at)),
    range: alias.slice(at + 1),
  };
}
function sourcePackage(
  from: string | null,
  name: string,
  allowed: string
): string | null {
  // Probe normal package lookup: Bun also classifies declared npm packages such as ws as built-ins.
  const paths =
    from === null
      ? [allowed]
      : createRequire(path.join(from, 'package.json')).resolve.paths(
          'indigo-installed-package-probe'
        );
  if (!paths) throw new Error('Installed package search paths are unavailable');
  for (const search of paths) {
    // An explicit install root excludes unrelated ancestor packages from both reads and resolution.
    if (!within(allowed, path.resolve(search))) continue;
    const folder = path.join(search, name);
    if (!existsSync(folder)) continue;
    const actual = directory(folder);
    if (!within(allowed, actual))
      throw new Error(
        'Installed dependency escapes the explicit dependency root: ' + name
      );
    return actual;
  }
  return null;
}
function candidates(mount: string, dependency: string): string[] {
  const segments = mount.split('/'),
    result = [mount + '/node_modules/' + dependency];
  for (let i = segments.length - 1; i >= 0; i--)
    if (segments[i] === 'node_modules')
      result.push(segments.slice(0, i + 1).join('/') + '/' + dependency);
  result.push(dependency);
  return [...new Set(result)];
}
/** Capture already installed declared dependencies only. Does not install, execute packages, import app config or contact services. */
export function captureInstalledDependencySnapshot(options: {
  projectRoot: string;
  dependencyRoot?: string;
  mode: 'runtime' | 'build';
  onProgress?: (progress: {
    packages: number;
    files: number;
    bytes: number;
  }) => void;
}): {
  proof: InstalledDependencySnapshot;
  manifest: DependencySnapshotManifest;
} {
  if (!['runtime', 'build'].includes(options.mode))
    throw new Error('Invalid dependency snapshot mode');
  const projectRoot = directory(options.projectRoot),
    dependencyRoot = directory(
      options.dependencyRoot ?? path.join(projectRoot, 'node_modules')
    );
  const projectSource = metadata(path.join(projectRoot, 'package.json')),
    project = projectSchema.parse(projectSource.value);
  if (
    Object.keys(project.overrides ?? {}).length ||
    Object.keys(project.resolutions ?? {}).length
  )
    throw new Error('Dependency overrides require an explicit snapshot policy');
  const locks = [
    'bun.lock',
    'bun.lockb',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
  ]
    .filter((name) => existsSync(path.join(projectRoot, name)))
    .map((name) =>
      Object.freeze({
        path: name,
        sha256: hashFile(path.join(projectRoot, name), 32 * 1024 * 1024).sha256,
      })
    );
  const resolutions: {
    from: string | null;
    name: string;
    directory: string | null;
  }[] = [];
  const packages = new Map<string, Package>(),
    mounts = new Map<string, Mount>(),
    edges: {
      from: string;
      name: string;
      range: string;
      to: string | null;
      optional: boolean;
    }[] = [];
  const limits = {
    files: 100000,
    bytes: 2 * 1024 * 1024 * 1024,
    packages: 4096,
  };
  let scannedFiles = 0,
    scannedBytes = 0;
  function capturePackage(folder: string): Package {
    const cached = packages.get(folder);
    if (cached) return cached;
    if (packages.size >= limits.packages)
      throw new Error('Dependency snapshot package limit exceeded');
    const source = metadata(path.join(folder, 'package.json')),
      parsed = packageSchema.parse(source.value);
    const declarations = {
        ...parsed.dependencies,
        ...parsed.optionalDependencies,
      },
      bundled = parsed.bundledDependencies ?? parsed.bundleDependencies;
    if (
      Array.isArray(bundled) &&
      bundled.some((name) => !(name in declarations))
    )
      throw new Error('Bundled dependency has no declared range');
    const pkg: Package = {
      directory: folder,
      name: parsed.name,
      version: parsed.version,
      manifestSha256: source.sha256,
      dependencies: parsed.dependencies,
      optionalDependencies: parsed.optionalDependencies,
      peerDependencies: parsed.peerDependencies,
      peerDependenciesMeta: parsed.peerDependenciesMeta,
      files: [],
    };
    packages.set(folder, pkg);
    options.onProgress?.({
      packages: packages.size,
      files: scannedFiles,
      bytes: scannedBytes,
    });
    return pkg;
  }
  function capturePackageFiles(pkg: Package) {
    const folder = pkg.directory;
    const files: (Omit<CapturedFile, 'path'> & { local: string })[] = [];
    const seen = new Set<string>();
    function walk(local: string, depth: number) {
      if (depth > 64) throw new Error('Dependency file ancestry exceeds limit');
      const current = path.join(folder, local),
        info = lstatSync(current);
      if (local === 'node_modules' || local.endsWith('/node_modules')) return;
      if (info.isSymbolicLink() || realpathSync(current) !== current)
        throw new Error('Redirected dependency file refused');
      const pieces = local.split('/');
      if (
        pieces.some(
          (value) =>
            value.toLowerCase().startsWith('.env') ||
            ['.git', '.aws', '.ssh', '.private-storage'].includes(
              value.toLowerCase()
            )
        )
      )
        throw new Error('Local or private dependency input refused');
      const folded = local.toLowerCase();
      if (seen.has(folded)) throw new Error('Dependency file case collision');
      seen.add(folded);
      if (info.isDirectory()) {
        for (const name of readdirSync(current).sort())
          walk(local ? local + '/' + name : name, depth + 1);
        return;
      }
      if (++scannedFiles > limits.files)
        throw new Error('Dependency snapshot file limit exceeded');
      const measured = hashFile(current);
      scannedBytes += measured.bytes;
      if (scannedBytes > limits.bytes)
        throw new Error('Dependency snapshot byte limit exceeded');
      files.push({ source: current, local, ...measured });
      if (scannedFiles % 1000 === 0)
        options.onProgress?.({
          packages: packages.size,
          files: scannedFiles,
          bytes: scannedBytes,
        });
    }
    walk('', 0);

    if (
      metadata(path.join(folder, 'package.json')).sha256 !== pkg.manifestSha256
    )
      throw new Error('Installed dependency metadata changed during capture');
    pkg.files = files;
  }
  function ensure(
    from: Mount | null,
    name: string,
    range: string,
    optional: boolean
  ) {
    if (edges.length >= 50000)
      throw new Error('Dependency edge limit exceeded');
    const selected = spec(name, range),
      folder = sourcePackage(from?.pkg.directory ?? null, name, dependencyRoot);
    resolutions.push({
      from: from?.pkg.directory ?? null,
      name,
      directory: folder,
    });
    if (!folder) {
      if (!optional)
        throw new Error('Required installed dependency missing: ' + name);
      edges.push({ from: from?.path ?? '.', name, range, to: null, optional });
      return;
    }
    const pkg = capturePackage(folder);
    if (pkg.name !== selected.name)
      throw new Error('Installed dependency identity mismatch: ' + name);
    let matches: boolean;
    try {
      matches = versionMatches(pkg.version, selected.range);
    } catch {
      throw new Error(
        'Unsupported dependency range: ' +
          name +
          ' declared by ' +
          (from?.pkg.name ?? 'project')
      );
    }
    if (!matches)
      throw new Error(
        'Installed dependency version mismatch: ' +
          name +
          ' declared by ' +
          (from?.pkg.name ?? 'project')
      );

    const paths = from ? candidates(from.path, name) : [name];
    // A transitive package may have a private copy even when the project
    // does not declare the hoisted version. Preserve the actual lookup path
    // so the trace and captured hashes refer to the same installed version.
    const physical = path
      .relative(dependencyRoot, folder)
      .split(path.sep)
      .join('/');
    const actualMount = paths.includes(physical) ? physical : undefined;
    let mount = actualMount
      ? mounts.get(actualMount)
      : paths.map((p) => mounts.get(p)).find((value) => value !== undefined);
    if (!mount || mount.pkg.directory !== pkg.directory) {
      const p =
        actualMount ?? (from ? from.path + '/node_modules/' + name : name);
      if (mounts.has(p)) throw new Error('Conflicting dependency mount');
      if (
        p.length > 4096 ||
        p.split('/').length > 128 ||
        mounts.size >= limits.packages
      )
        throw new Error('Dependency mount limit exceeded');
      mount = { path: p, pkg };
      mounts.set(p, mount);
    }
    edges.push({
      from: from?.path ?? '.',
      name,
      range,
      to: mount.path,
      optional,
    });
  }
  const roots = {
    ...(options.mode === 'build' ? project.devDependencies : {}),
    ...project.dependencies,
    ...project.optionalDependencies,
  };
  for (const name of Object.keys(roots).sort())
    ensure(null, name, roots[name] ?? '', name in project.optionalDependencies);
  const expanded = new Set<string>();
  for (;;) {
    const next = [...mounts.values()].find(
      (mount) => !expanded.has(mount.path)
    );
    if (!next) break;
    expanded.add(next.path);
    const declared = {
      ...next.pkg.dependencies,
      ...next.pkg.optionalDependencies,
    };
    for (const name of Object.keys(declared).sort())
      ensure(
        next,
        name,
        declared[name] ?? '',
        name in next.pkg.optionalDependencies
      );
    for (const name of Object.keys(next.pkg.peerDependencies).sort())
      ensure(
        next,
        name,
        next.pkg.peerDependencies[name] ?? '',
        next.pkg.peerDependenciesMeta[name]?.optional === true
      );
  }
  for (const edge of edges) {
    const paths =
      edge.from === '.' ? [edge.name] : candidates(edge.from, edge.name);
    const resolved = paths.find((p) => mounts.has(p)) ?? null;
    if (resolved !== edge.to)
      throw new Error(
        'Materialized dependency resolution would differ: ' + edge.name
      );
  }
  for (const pkg of packages.values()) capturePackageFiles(pkg);
  const files: CapturedFile[] = [];
  for (const mount of mounts.values())
    for (const file of mount.pkg.files) {
      const p = mount.path + '/' + file.local;
      if (files.length >= limits.files || p.length > 4096)
        throw new Error('Materialized dependency inventory exceeds limit');
      files.push({
        source: file.source,
        path: p,
        bytes: file.bytes,
        sha256: file.sha256,
      });
    }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (new Set(files.map((row) => row.path.toLowerCase())).size !== files.length)
    throw new Error('Materialized dependency path collision');
  const bytes = files.reduce((n, file) => n + file.bytes, 0);
  if (bytes > limits.bytes)
    throw new Error('Materialized dependency byte limit exceeded');
  const body = {
    formatVersion: 1 as const,
    kind: 'installed-dependency-snapshot' as const,
    mode: options.mode,
    projectManifestSha256: projectSource.sha256,
    locks: Object.freeze(locks),
    packages: Object.freeze(
      [...mounts.values()]
        .map((mount) =>
          Object.freeze({
            path: mount.path,
            name: mount.pkg.name,
            version: mount.pkg.version,
            manifestSha256: mount.pkg.manifestSha256,
          })
        )
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    ),
    edges: Object.freeze(
      edges
        .map((edge) => Object.freeze(edge))
        .sort((a, b) =>
          JSON.stringify(a) < JSON.stringify(b)
            ? -1
            : JSON.stringify(a) > JSON.stringify(b)
              ? 1
              : 0
        )
    ),
    files: Object.freeze(
      files.map(({ path, bytes, sha256 }) =>
        Object.freeze({ path, bytes, sha256 })
      )
    ),
    bytes,
  };
  const manifest: DependencySnapshotManifest = Object.freeze({
    ...body,
    digest: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
  });
  const proof: InstalledDependencySnapshot = Object.freeze({
    [key]: true as const,
  });
  captures.set(proof, {
    projectRoot,
    dependencyRoot,
    projectManifest: projectSource.sha256,
    locks,
    packages: [...packages.values()],
    files,
    manifest,
    resolutions,
  });
  return Object.freeze({ proof, manifest });
}
/** Creates one fresh real directory. A failed copy never returns a completion receipt; its owned partial output is retained for explicit cleanup. */
export function materializeInstalledDependencySnapshot(
  proof: InstalledDependencySnapshot,
  destination: string
): DependencySnapshotManifest {
  const captured = captures.get(proof);
  if (!captured) throw new Error('Unverified dependency snapshot');
  materializeDependencyFiles(captured, destination, captured.files);
  return captured.manifest;
}
function prepareDependencyMaterialization(
  captured: Capture,
  destination: string
) {
  if (
    typeof destination !== 'string' ||
    !path.isAbsolute(destination) ||
    destination.length > 4096
  )
    throw new Error('Absolute snapshot destination required');
  const target = path.resolve(destination),
    parent = path.dirname(target);
  if (
    realpathSync(parent) !== parent ||
    lstatSync(parent).isSymbolicLink() ||
    !lstatSync(parent).isDirectory()
  )
    throw new Error('Redirected snapshot destination parent');
  if (
    within(captured.projectRoot, target) ||
    within(captured.dependencyRoot, target) ||
    within(target, captured.projectRoot) ||
    within(target, captured.dependencyRoot)
  )
    throw new Error('Dependency snapshot output overlaps its source');
  if (existsSync(target))
    throw new Error('Dependency snapshot destination must be absent');
  if (
    metadata(path.join(captured.projectRoot, 'package.json')).sha256 !==
    captured.projectManifest
  )
    throw new Error('Project dependency declarations changed');
  const currentLocks = [
    'bun.lock',
    'bun.lockb',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
  ].filter((name) => existsSync(path.join(captured.projectRoot, name)));
  if (
    JSON.stringify(currentLocks) !==
    JSON.stringify(captured.locks.map((lock) => lock.path))
  )
    throw new Error('Dependency lock inventory changed');
  for (const lock of captured.locks)
    if (
      hashFile(path.join(captured.projectRoot, lock.path), 32 * 1024 * 1024)
        .sha256 !== lock.sha256
    )
      throw new Error('Dependency lock evidence changed');
  for (const pkg of captured.packages)
    if (
      metadata(path.join(pkg.directory, 'package.json')).sha256 !==
      pkg.manifestSha256
    )
      throw new Error('Installed dependency metadata changed');
  for (const edge of captured.resolutions)
    if (
      sourcePackage(edge.from, edge.name, captured.dependencyRoot) !==
      edge.directory
    )
      throw new Error('Installed dependency resolution changed');
  for (const pkg of captured.packages)
    verifyTree(
      pkg.directory,
      pkg.files.map((file) => ({
        path: file.local,
        bytes: file.bytes,
        sha256: file.sha256,
      })),
      true
    );
  mkdirSync(target);
  return target;
}
function dependencyCopyDestination(target: string, file: CapturedFile) {
  if (realpathSync(target) !== target || lstatSync(target).isSymbolicLink())
    throw new Error('Snapshot destination changed');
  const to = path.join(target, ...file.path.split('/'));
  if (!within(target, to) || to === target)
    throw new Error('Dependency destination escaped root');
  mkdirSync(path.dirname(to), { recursive: true });
  if (realpathSync(path.dirname(to)) !== path.dirname(to))
    throw new Error('Redirected snapshot destination');
  return to;
}
function verifyCopiedDependency(file: CapturedFile, to: string) {
  const copied = hashFile(to);
  if (copied.sha256 !== file.sha256 || copied.bytes !== file.bytes)
    throw new Error('Copied dependency bytes changed');
}
function materializeDependencyFiles(
  captured: Capture,
  destination: string,
  files: readonly CapturedFile[]
): void {
  const target = prepareDependencyMaterialization(captured, destination);
  for (const file of files) {
    const to = dependencyCopyDestination(target, file);
    copyFileSync(file.source, to, constants.COPYFILE_EXCL);
    verifyCopiedDependency(file, to);
  }
  verifyTree(target, files, false);
}

/** Bounded parallel byte copies with the same complete source/output checks. All active copies settle before failure returns; partial output remains held. */
export async function materializeInstalledDependencySnapshotAsync(
  proof: InstalledDependencySnapshot,
  destination: string
): Promise<DependencySnapshotManifest> {
  const captured = captures.get(proof);
  if (!captured) throw new Error('Unverified dependency snapshot');
  const target = prepareDependencyMaterialization(captured, destination),
    state: { failed: boolean; error: unknown } = {
      failed: false,
      error: undefined,
    };
  const files = captured.files;
  let cursor = 0;
  async function worker() {
    while (!state.failed && cursor < files.length) {
      const file = files[cursor++];
      if (!file) throw new Error('Captured dependency file disappeared');
      try {
        const to = dependencyCopyDestination(target, file);
        await copyFileAsync(file.source, to, constants.COPYFILE_EXCL);
        // An async copy yields control: recheck directories before inspecting bytes.
        if (dependencyCopyDestination(target, file) !== to)
          throw new Error('Dependency destination changed');
        verifyCopiedDependency(file, to);
      } catch (error) {
        if (!state.failed) {
          state.failed = true;
          state.error = error;
        }
      }
    }
  }
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(4, captured.files.length) }, () => worker())
  );
  for (const result of settled)
    if (result.status === 'rejected') throw result.reason;
  if (state.failed) throw state.error;
  verifyTree(target, captured.files, false);
  return captured.manifest;
}

function verifyTree(
  root: string,
  expected: readonly { path: string; bytes: number; sha256: string }[],
  skipNestedDependencies: boolean
) {
  const files = new Map(expected.map((file) => [file.path, file]));
  const directories = new Set(['']);
  for (const file of expected) {
    const segments = file.path.split('/');
    for (let i = 1; i < segments.length; i++)
      directories.add(segments.slice(0, i).join('/'));
  }
  let visited = 0,
    measured = 0;
  function walk(local: string, depth: number) {
    if (++visited > 200000 || depth > 128)
      throw new Error('Dependency verification inventory exceeds limit');
    if (
      skipNestedDependencies &&
      (local === 'node_modules' || local.endsWith('/node_modules'))
    )
      return;
    const current = path.join(root, ...local.split('/'));
    if (
      realpathSync(current) !== current ||
      lstatSync(current).isSymbolicLink()
    )
      throw new Error('Redirected dependency verification input');
    const info = lstatSync(current);
    if (info.isDirectory()) {
      if (!directories.has(local) && !skipNestedDependencies)
        throw new Error('Unexpected dependency directory');
      for (const name of readdirSync(current).sort())
        walk(local ? local + '/' + name : name, depth + 1);
      return;
    }
    const expectedFile = files.get(local);
    if (!expectedFile || !info.isFile())
      throw new Error('Unexpected dependency file');
    const currentHash = hashFile(current);
    if (
      currentHash.bytes !== expectedFile.bytes ||
      currentHash.sha256 !== expectedFile.sha256
    )
      throw new Error('Dependency file bytes changed');
    measured++;
  }
  walk('', 0);
  if (measured !== expected.length)
    throw new Error('Dependency files are missing');
}
/** Recheck the copied tree without consulting installed packages. No extra files, redirects or changed bytes are accepted. */
export function verifyMaterializedDependencySnapshot(
  proof: InstalledDependencySnapshot,
  destination: string
): DependencySnapshotManifest {
  const captured = captures.get(proof);
  if (!captured) throw new Error('Unverified dependency snapshot');
  if (!path.isAbsolute(destination) || destination.length > 4096)
    throw new Error('Absolute snapshot destination required');
  const target = path.resolve(destination);
  if (
    realpathSync(target) !== target ||
    lstatSync(target).isSymbolicLink() ||
    !lstatSync(target).isDirectory()
  )
    throw new Error('Redirected dependency snapshot');
  verifyTree(target, captured.manifest.files, false);
  return captured.manifest;
}

const selectionKey: unique symbol = Symbol('installed-dependency-selection');
export interface InstalledDependencySelection {
  readonly [selectionKey]: true;
}
export interface DependencySelectionManifest {
  readonly formatVersion: 1;
  readonly kind: 'installed-dependency-selection';
  readonly snapshotDigest: string;
  readonly requestedPaths: readonly string[];
  readonly files: DependencySnapshotManifest['files'];
  readonly bytes: number;
  readonly digest: string;
  readonly dependencyClosureVerified: false;
}
interface Selection {
  snapshot: Capture;
  files: readonly CapturedFile[];
  manifest: DependencySelectionManifest;
}
const selections = new WeakMap<InstalledDependencySelection, Selection>();
/** Select only captured files. Package metadata and root licence notices accompany selected package payloads. This does not invent a dependency trace or claim recursive closure. */
export function captureInstalledDependencySelection(
  proof: InstalledDependencySnapshot,
  paths: readonly string[]
): {
  proof: InstalledDependencySelection;
  manifest: DependencySelectionManifest;
} {
  const snapshot = captures.get(proof);
  if (!snapshot) throw new Error('Unverified dependency snapshot');
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 100000)
    throw new Error('Dependency selection path limit exceeded');
  const known = new Map(snapshot.files.map((file) => [file.path, file]));
  const requested = new Set<string>(),
    folded = new Set<string>();
  for (const input of paths) {
    assertSnapshotPath(input);
    if (folded.has(input.toLowerCase()))
      throw new Error('Duplicate dependency selection path');
    if (!known.has(input))
      throw new Error('Dependency selection file was not captured: ' + input);
    requested.add(input);
    folded.add(input.toLowerCase());
  }
  const packagePaths = new Set(
    snapshot.manifest.packages.map((pkg) => pkg.path)
  );
  const selected = new Set(requested),
    packages = new Set<string>();
  for (const file of requested) {
    let directory = path.posix.dirname(file);
    while (directory !== '.' && !packagePaths.has(directory))
      directory = path.posix.dirname(directory);
    if (directory === '.')
      throw new Error('Dependency selection has no captured package');
    packages.add(directory);
  }
  for (const pkg of packages) {
    const manifest = pkg + '/package.json';
    if (!known.has(manifest))
      throw new Error('Captured package metadata is missing');
    selected.add(manifest);
  }
  for (const file of known.keys()) {
    if (
      packages.has(path.posix.dirname(file)) &&
      isDependencyNoticeFilename(path.posix.basename(file))
    )
      selected.add(file);
  }
  const files = [...selected].sort().map((file) => {
    const captured = known.get(file);
    if (!captured) throw new Error('Dependency selection input disappeared');
    if (captured.bytes > MAX_SELECTED_DEPENDENCY_FILE_BYTES)
      throw new Error('Selected dependency file exceeds runtime limit');
    return captured;
  });
  const bytes = files.reduce((n, f) => n + f.bytes, 0);
  if (files.length > 100000 || bytes > 2 * 1024 * 1024 * 1024)
    throw new Error('Dependency selection exceeds runtime limits');
  const content = {
    formatVersion: 1 as const,
    kind: 'installed-dependency-selection' as const,
    snapshotDigest: snapshot.manifest.digest,
    requestedPaths: Object.freeze([...requested].sort()),
    files: Object.freeze(
      files.map(({ path, bytes, sha256 }) =>
        Object.freeze({ path, bytes, sha256 })
      )
    ),
    bytes,
    dependencyClosureVerified: false as const,
  };
  const manifest: DependencySelectionManifest = Object.freeze({
    ...content,
    digest: createHash('sha256').update(JSON.stringify(content)).digest('hex'),
  });
  const selection: InstalledDependencySelection = Object.freeze({
    [selectionKey]: true as const,
  });
  selections.set(selection, { snapshot, files, manifest });
  return Object.freeze({ proof: selection, manifest });
}
export function materializeInstalledDependencySelection(
  proof: InstalledDependencySelection,
  destination: string
): DependencySelectionManifest {
  const selected = selections.get(proof);
  if (!selected) throw new Error('Unverified dependency selection');
  materializeDependencyFiles(selected.snapshot, destination, selected.files);
  return selected.manifest;
}
/** Reject changed bytes, missing files, redirects and extra payloads without reading the original install. */
export function verifyMaterializedDependencySelection(
  proof: InstalledDependencySelection,
  destination: string
): DependencySelectionManifest {
  const selected = selections.get(proof);
  if (!selected) throw new Error('Unverified dependency selection');
  if (!path.isAbsolute(destination) || destination.length > 4096)
    throw new Error('Absolute snapshot destination required');
  const target = path.resolve(destination);
  if (
    realpathSync(target) !== target ||
    lstatSync(target).isSymbolicLink() ||
    !lstatSync(target).isDirectory()
  )
    throw new Error('Redirected dependency selection');
  verifyTree(target, selected.files, false);
  return selected.manifest;
}
