import {
  type DependencySnapshotManifest,
  captureInstalledDependencySnapshot,
} from './installed-dependency-snapshot';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const lockNames = [
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
] as const;

function canonicalDirectory(input: string): string {
  if (
    typeof input !== 'string' ||
    input.length > 4096 ||
    !isAbsolute(input) ||
    realpathSync(input) !== resolve(input) ||
    lstatSync(input).isSymbolicLink() ||
    !lstatSync(input).isDirectory()
  )
    throw new Error(
      'Preview dependencies require canonical absolute directories'
    );
  return resolve(input);
}
function hash(file: string): string {
  const before = lstatSync(file);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.size > 32 * 1024 * 1024 ||
    realpathSync(file) !== resolve(file)
  )
    throw new Error('Invalid preview dependency metadata');
  const bytes = readFileSync(file),
    after = lstatSync(file);
  if (
    bytes.length !== before.size ||
    before.ino !== after.ino ||
    before.dev !== after.dev ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs
  )
    throw new Error('Preview dependency metadata changed');
  return createHash('sha256').update(bytes).digest('hex');
}
function inputs(project: string) {
  return {
    projectManifestSha256: hash(join(project, 'package.json')),
    locks: lockNames
      .filter((name) => existsSync(join(project, name)))
      .map((name) => ({
        path: name,
        sha256: hash(join(project, name)),
      })),
  };
}

/** Select a separately installed matching build graph without installing or executing it. */
export function captureLocalPreviewDependencies(
  projectRoot: string,
  dependencyRoot: string
): { root: string; manifest: DependencySnapshotManifest } {
  const project = canonicalDirectory(projectRoot),
    root = canonicalDirectory(dependencyRoot);
  if (basename(root) !== 'node_modules')
    throw new Error('Preview dependencies require a node_modules directory');
  const expected = inputs(project),
    installed = inputs(dirname(root));
  if (
    expected.locks.length === 0 ||
    JSON.stringify(expected) !== JSON.stringify(installed)
  )
    throw new Error('Preview dependency manifest and lock inputs must match');
  const { manifest } = captureInstalledDependencySnapshot({
    projectRoot: project,
    dependencyRoot: root,
    mode: 'build',
  });
  if (
    manifest.projectManifestSha256 !== expected.projectManifestSha256 ||
    JSON.stringify(manifest.locks) !== JSON.stringify(expected.locks) ||
    JSON.stringify(inputs(project)) !== JSON.stringify(expected) ||
    JSON.stringify(inputs(dirname(root))) !== JSON.stringify(installed)
  )
    throw new Error('Preview dependency inputs changed during capture');
  return { root, manifest };
}

export function assertPreviewDependencySource(
  files: readonly { path: string; content: Buffer }[],
  manifest: DependencySnapshotManifest
): void {
  for (const expected of [
    { path: 'package.json', sha256: manifest.projectManifestSha256 },
    ...manifest.locks,
  ]) {
    const file = files.find((entry) => entry.path === expected.path);
    if (
      !file ||
      createHash('sha256').update(file.content).digest('hex') !==
        expected.sha256
    )
      throw new Error(
        'Preview source does not match captured dependency inputs'
      );
  }
}
