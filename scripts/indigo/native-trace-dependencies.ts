import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const brand: unique symbol = Symbol('verified-native-trace-dependencies');
export interface VerifiedNativeTraceDependencies {
  readonly [brand]: true;
}
interface PackageIdentity {
  name: string;
  directory: string;
  manifestSha256: string;
}
interface Capture {
  projectRoot: string;
  projectManifestSha256: string;
  packages: readonly PackageIdentity[];
}
// Proofs are process-local capabilities, not caller-supplied manifests. Weak keys retain no completed verification run.
const proofs = new WeakMap<VerifiedNativeTraceDependencies, Capture>();
const name = z
  .string()
  .min(1)
  .max(214)
  .regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/);
const dependencyMap = z
  .record(name, z.string().min(1).max(4096))
  .refine((value) => Object.keys(value).length <= 2048);
const projectSchema = z
  .object({
    dependencies: dependencyMap.default({}),
    optionalDependencies: dependencyMap.default({}),
  })
  .passthrough();
function metadata(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024)
    throw new Error('Invalid installed dependency metadata');
  const bytes = readFileSync(file);
  return {
    value: JSON.parse(bytes.toString('utf8')) as unknown,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
/** Capture only already-installed declared runtime packages; no installs, imports, dependency code or customer data reads. */
export function captureNativeTraceDependencies(
  projectRoot: string,
  dependencyRoot: string
): VerifiedNativeTraceDependencies {
  const root = realpathSync(projectRoot),
    modules = realpathSync(dependencyRoot),
    source = metadata(path.join(root, 'package.json'));
  if (!statSync(root).isDirectory() || !statSync(modules).isDirectory())
    throw new Error('Invalid installed dependency roots');
  const project = projectSchema.parse(source.value),
    packages: PackageIdentity[] = [];
  for (const packageName of Object.keys({
    ...project.dependencies,
    ...project.optionalDependencies,
  }).sort()) {
    let directory: string;
    try {
      directory = realpathSync(path.join(modules, packageName));
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        continue;
      throw error;
    }
    if (!statSync(directory).isDirectory())
      throw new Error('Installed runtime dependency is not a directory');
    const manifest = metadata(path.join(directory, 'package.json'));
    if (
      z.object({ name }).passthrough().parse(manifest.value).name !==
      packageName
    )
      throw new Error(
        'Installed dependency identity does not match its declaration'
      );
    packages.push(
      Object.freeze({
        name: packageName,
        directory,
        manifestSha256: manifest.sha256,
      })
    );
  }
  const proof: VerifiedNativeTraceDependencies = Object.freeze({
    [brand]: true as const,
  });
  proofs.set(proof, {
    projectRoot: root,
    projectManifestSha256: source.sha256,
    packages: Object.freeze(packages),
  });
  return proof;
}
/** Only exact generated alias locations and captured package targets qualify. All other redirects remain refused. */
export function verifyNativeTraceDependencyLink(
  proof: VerifiedNativeTraceDependencies,
  input: { projectRoot: string; relativePath: string; target: string }
): { name: string; manifestSha256: string } | null {
  const captured = proofs.get(proof);
  if (!captured || captured.projectRoot !== realpathSync(input.projectRoot))
    throw new Error('Unverified native dependency capture');
  if (
    metadata(path.join(captured.projectRoot, 'package.json')).sha256 !==
    captured.projectManifestSha256
  )
    throw new Error(
      'Runtime dependency declarations changed during verification'
    );
  const segments = input.relativePath.split(path.sep);
  if (
    segments.length !== 2 ||
    segments[0] !== 'node_modules' ||
    !/^[a-zA-Z0-9@._-]+-[a-f0-9]{16}$/.test(segments[1] ?? '')
  )
    return null;
  const target = realpathSync(input.target),
    pkg = captured.packages.find((value) => value.directory === target);
  if (!pkg) return null;
  if (
    !statSync(target).isDirectory() ||
    metadata(path.join(target, 'package.json')).sha256 !== pkg.manifestSha256
  )
    throw new Error('Captured runtime dependency metadata changed');
  return Object.freeze({ name: pkg.name, manifestSha256: pkg.manifestSha256 });
}
