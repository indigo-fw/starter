import type { ModuleRegistryEntry } from './registry';
import {
  type SnapshotFile,
  assertSnapshotPath,
  isModuleMailPath,
} from './source-snapshot';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import ts from 'typescript';
import { z } from 'zod';

export interface ProfileModule {
  id: string;
  projectFiles: readonly string[];
}
export interface ModuleSourceProfile {
  name: string;
  modules: readonly string[];
  /** Explicit build access, not a replacement for commercial license validation. */
  availablePaidModules: readonly string[];
}
export interface ResolvedSourceProfile {
  name: string;
  modules: string[];
  omittedModules: string[];
  omittedProjectFiles: string[];
}

function projectFile(path: string) {
  if (/^emails\//i.test(path)) {
    if (!isModuleMailPath(path)) throw Error('Invalid module email path');
    return path;
  }
  return 'src/' + path;
}

/** Pure dependency resolution. Runtime toggles cannot supply unavailable paid code. */
export function resolveSourceProfile(
  profile: ModuleSourceProfile,
  registry: readonly ModuleRegistryEntry[],
  manifests: readonly ProfileModule[]
): ResolvedSourceProfile {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(profile.name))
    throw new Error('Invalid source profile name');
  if (
    registry.length > 128 ||
    manifests.length > 128 ||
    profile.modules.length > 128 ||
    profile.availablePaidModules.length > 128
  )
    throw new Error('Source profile exceeds module limit');
  const entries = new Map(registry.map((entry) => [entry.id, entry]));
  const configs = new Map(manifests.map((entry) => [entry.id, entry]));
  if (entries.size !== registry.length || configs.size !== manifests.length)
    throw new Error('Duplicate module identity');
  for (const id of [
    ...entries.keys(),
    ...configs.keys(),
    ...profile.availablePaidModules,
  ])
    if (!/^core-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || !entries.has(id))
      throw new Error('Unknown or invalid module: ' + id);
  const paid = new Set(profile.availablePaidModules);
  const selected = new Set<string>();
  const visiting = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error('Cyclic module dependency: ' + id);
    if (selected.has(id)) return;
    const entry = entries.get(id);
    if (!entry || !configs.has(id))
      throw new Error('Module source unavailable: ' + id);
    if (entry.free !== true && !paid.has(id))
      throw new Error('Paid module unavailable to profile: ' + id);
    visiting.add(id);
    for (const dependency of entry.requires ?? []) visit(dependency);
    visiting.delete(id);
    selected.add(id);
  }
  for (const entry of registry) if (entry.required) visit(entry.id);
  for (const id of profile.modules) visit(id);
  const owners = new Map<string, string>();
  for (const config of manifests) {
    if (config.projectFiles.length > 1024)
      throw new Error('Module project file limit exceeded');
    for (const path of config.projectFiles) {
      assertSnapshotPath(path);
      if (
        path.startsWith('src/') ||
        path.startsWith('core-') ||
        path.startsWith('core/')
      )
        throw new Error(
          'Project files must be relative to project space inside src'
        );
      const canonical = projectFile(path).toLowerCase();
      if (owners.has(canonical))
        throw new Error('Conflicting project file ownership: ' + path);
      owners.set(canonical, config.id);
    }
  }
  return {
    name: profile.name,
    modules: [...selected].sort(),
    omittedModules: registry
      .filter((entry) => !selected.has(entry.id))
      .map((entry) => entry.id)
      .sort(),
    omittedProjectFiles: manifests
      .filter((entry) => !selected.has(entry.id))
      .flatMap((entry) => entry.projectFiles.map(projectFile))
      .sort(),
  };
}

/** Excludes physical module code and scaffolded wrappers, not just generated registration. */
export function profileSourceFiles(
  files: readonly SnapshotFile[],
  resolved: ResolvedSourceProfile
): SnapshotFile[] {
  const included = new Set(resolved.modules);
  const known = new Set([...resolved.modules, ...resolved.omittedModules]);
  const omitted = new Set(
    resolved.omittedProjectFiles.map((path) => path.toLowerCase())
  );
  return files.filter((file) => {
    assertSnapshotPath(file.path);
    const normalized = file.path.toLowerCase();
    const parts = normalized.split('/');
    if (parts[0] === 'src' && parts[1]?.startsWith('core-')) {
      if (!known.has(parts[1]) || file.path.split('/')[1] !== parts[1])
        throw new Error('Unclassified module source: ' + parts[1]);
      return included.has(parts[1]);
    }
    // A fresh integration prevents stale routes, jobs, schemas and procedure docs surviving removal.
    if (
      normalized.startsWith('src/generated/') ||
      normalized === 'indigo.config.ts'
    )
      return false;
    return !omitted.has(file.path.toLowerCase());
  });
}

/** Verification subprocesses inherit OS plumbing, never application credentials or runtime injection options. */
export function sourceVerificationEnvironment(
  source: Readonly<Record<string, string | undefined>>
): NodeJS.ProcessEnv {
  const allowed = new Set([
    'PATH',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'TEMP',
    'TMP',
    'TMPDIR',
    'HOME',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'BUN_INSTALL',
    'LANG',
    'LC_ALL',
    'TZ',
    'SYSTEMDRIVE',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'OS',
  ]);
  return {
    ...Object.fromEntries(
      Object.entries(source).filter(([key]) => allowed.has(key.toUpperCase()))
    ),
    NODE_ENV: 'test',
  };
}

/** Mandatory release gate for physical module paths and owned project wrappers. */
export function assertFreeModulePaths(
  paths: readonly string[],
  registry: readonly ModuleRegistryEntry[],
  manifests: readonly ProfileModule[]
): void {
  const profile = resolveSourceProfile(
    {
      name: 'public-starter',
      modules: registry
        .filter((entry) => entry.free === true)
        .map((entry) => entry.id),
      availablePaidModules: [],
    },
    registry,
    manifests
  );
  const omitted = new Set(profile.omittedModules);
  const wrappers = new Set(
    profile.omittedProjectFiles.map((path) => path.toLowerCase())
  );
  const known = new Set(registry.map((entry) => entry.id));
  const violations: string[] = [];
  for (const path of paths) {
    assertSnapshotPath(path);
    const normalized = path.toLowerCase(),
      parts = normalized.split('/');
    if (
      wrappers.has(normalized) ||
      (parts[0] === 'src' &&
        parts[1]?.startsWith('core-') &&
        (!known.has(parts[1]) || omitted.has(parts[1])))
    )
      violations.push(path);
  }
  if (violations.length)
    throw new Error(
      'Public starter contains paid or unclassified module files. Prepare a reviewed free artifact first: ' +
        violations.slice(0, 8).join(', ')
    );
}

/**
 * Static source boundary check, including tests and templates; it never imports application code.
 * Files below src that no module owns belong to the free base. src/generated does not count,
 * because every installation writes its own.
 */
export function freeToPaidImports(
  files: readonly SnapshotFile[],
  registry: readonly ModuleRegistryEntry[],
  manifests: readonly ProfileModule[]
): { file: string; dependency: string }[] {
  const entries = new Map(registry.map((entry) => [entry.id, entry]));
  const projectOwners = new Map(
    manifests.flatMap((entry) =>
      entry.projectFiles.map(
        (path) => [projectFile(path).toLowerCase(), entry.id] as const
      )
    )
  );
  function owner(path: string): string | undefined {
    const canonical = path.toLowerCase();
    const parts = canonical.split('/');
    if (parts[0] === 'src' && parts[1]?.startsWith('core-')) return parts[1];
    for (const candidate of [
      canonical,
      canonical + '.ts',
      canonical + '.tsx',
      canonical + '/index.ts',
      canonical + '/index.tsx',
    ]) {
      const found = projectOwners.get(candidate);
      if (found) return found;
    }
    return undefined;
  }
  const violations: { file: string; dependency: string }[] = [];
  for (const file of files) {
    if (!/\.(?:[cm]?ts|tsx)$/.test(file.path)) continue;
    const sourceOwner = owner(file.path);
    if (
      sourceOwner
        ? entries.get(sourceOwner)?.free !== true
        : !file.path.startsWith('src/') ||
          file.path.startsWith('src/generated/')
    )
      continue;
    const seen = new Set<string>();
    for (const { fileName } of ts.preProcessFile(
      file.content.toString('utf8'),
      true,
      true
    ).importedFiles) {
      const target = fileName.startsWith('@/')
        ? 'src/' + fileName.slice(2)
        : fileName.startsWith('.')
          ? posix.normalize(posix.join(posix.dirname(file.path), fileName))
          : undefined;
      const dependency = target && owner(target);
      if (
        dependency &&
        entries.has(dependency) &&
        entries.get(dependency)?.free !== true &&
        !seen.has(dependency)
      ) {
        seen.add(dependency);
        violations.push({ file: file.path, dependency });
      }
    }
  }
  return violations;
}

const profilePin = z.strictObject({
  name: z
    .string()
    .max(120)
    .regex(/^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*\.json$/),
  bytes: z
    .number()
    .int()
    .min(1)
    .max(1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
type ProfilePin = z.infer<typeof profilePin>;

// Extra source directories are TypeScript-only except for reviewed, adjacent JSON inputs.
export function profileJsonPins(bytes: Buffer): ProfilePin[] {
  if (bytes.length > 32768) throw new Error('Invalid source JSON manifest');
  const pins = z
    .strictObject({
      version: z.literal(1),
      files: z.array(profilePin).min(1).max(32),
    })
    .parse(JSON.parse(bytes.toString('utf8'))).files;
  const names = new Set<string>();
  for (const pin of pins) {
    assertSnapshotPath(pin.name);
    if (names.has(pin.name) || pin.name === 'indigo-profile.json')
      throw new Error('Invalid source JSON identity');
    names.add(pin.name);
  }
  return pins;
}

export function checkProfileJson(pin: ProfilePin, bytes: Buffer) {
  if (
    bytes.length !== pin.bytes ||
    createHash('sha256').update(bytes).digest('hex') !== pin.sha256
  )
    throw new Error('Source JSON does not match the reviewed file');
  JSON.parse(bytes.toString('utf8'));
}
