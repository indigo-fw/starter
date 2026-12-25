import type { ModuleConfig } from '../../src/core/lib/module/module-config';
import {
  readEffectiveModuleConfigurations,
  renderEffectiveModuleConfiguration,
} from './effective-module-config';
import {
  type ModuleSourceProfile,
  type ProfileModule,
  type ResolvedSourceProfile,
  profileSourceFiles,
  resolveSourceProfile,
} from './module-profile';
import {
  type ProjectIntegration,
  requireProjectIntegrationModules,
} from './project-integrations';
import { type ModuleRegistryEntry, REGISTRY } from './registry';
import type { SnapshotFile } from './source-snapshot';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

/** Apply the same physical source boundary used by the source-profile verifier, before any build or database. */
export function prepareLocalPreviewProfile(input: {
  files: readonly SnapshotFile[];
  profile: ModuleSourceProfile;
  registry: readonly ModuleRegistryEntry[];
  manifests: readonly ProfileModule[];
  integrations: readonly ProjectIntegration[];
  configurations?: readonly ModuleConfig[];
}): { files: SnapshotFile[]; profile: ResolvedSourceProfile } {
  const profile = resolveSourceProfile(
    parseLocalPreviewSourceProfile(input.profile),
    input.registry,
    input.manifests
  );
  requireProjectIntegrationModules(input.integrations, profile.modules);
  const files = profileSourceFiles(input.files, profile);
  const content = input.configurations
    ? renderEffectiveModuleConfiguration({
        configurations: input.configurations,
        selected: profile.modules,
        registry: input.registry,
      })
    : profile.modules
        .map(
          (id, index) =>
            'import m' +
            index +
            ' from ' +
            JSON.stringify('./src/' + id + '/module.config') +
            ';'
        )
        .join('\n') +
      '\nexport default [' +
      profile.modules.map((_, index) => 'm' + index).join(',') +
      '];\n';
  files.push({
    path: 'indigo.config.ts',
    content: Buffer.from(content),
    executable: false,
  });
  return { files, profile };
}

/** An installed-profile rehearsal must not install merely available module source. */
export function prepareInstalledPreviewProfile(
  input: Omit<Parameters<typeof prepareLocalPreviewProfile>[0], 'profile'> & {
    name: string;
    installed: readonly ModuleConfig[];
    omittedModules: readonly string[];
  }
): ReturnType<typeof prepareLocalPreviewProfile> {
  const omitted = z.array(sourceModuleId).max(128).parse(input.omittedModules);
  const installedIds = input.installed.map((entry) => entry.id);
  const installed = new Set(installedIds);
  if (
    installed.size !== installedIds.length ||
    new Set(omitted).size !== omitted.length ||
    omitted.some((id) => !installed.has(id))
  )
    throw new Error(
      'Installed profile requires unique installed and omitted modules'
    );
  const selected = prepareLocalPreviewProfile({
    ...input,
    configurations: input.configurations ?? input.installed,
    profile: {
      name: input.name,
      modules: installedIds.filter((id) => !omitted.includes(id)),
      availablePaidModules: input.registry
        .filter((entry) => installed.has(entry.id) && entry.free !== true)
        .map((entry) => entry.id),
    },
  });
  if (
    selected.profile.modules.some((id) => !installed.has(id)) ||
    omitted.some((id) => selected.profile.modules.includes(id))
  )
    throw new Error(
      'Installed profile cannot add a module or retain an omitted dependency'
    );
  return selected;
}

export function assertPreviewRuntimeProfile(
  selected: ResolvedSourceProfile | null,
  compiled: ResolvedSourceProfile | undefined
): void {
  if (selected && compiled && !isDeepStrictEqual(selected, compiled))
    throw new Error(
      'Retained compiler profile must equal the physically selected preview profile'
    );
}

export async function selectLocalPreviewProfile(
  root: string,
  files: SnapshotFile[],
  profile: ModuleSourceProfile | 'installed' | undefined
): Promise<{ files: SnapshotFile[]; profile: ResolvedSourceProfile | null }> {
  if (profile === undefined) return { files, profile: null };
  const captured = readEffectiveModuleConfigurations(root, files, REGISTRY);
  const { configurations, manifests, integrations } = captured;
  if (profile === 'installed')
    return prepareInstalledPreviewProfile({
      name: profile,
      files,
      registry: REGISTRY,
      configurations,
      manifests,
      integrations,
      installed: captured.installed,
      omittedModules: [],
    });
  return prepareLocalPreviewProfile({
    files,
    profile,
    registry: REGISTRY,
    manifests,
    integrations,
    configurations,
  });
}

const sourceModuleId = z
  .string()
  .max(80)
  .regex(/^core-[a-z0-9]+(?:-[a-z0-9]+)*$/);
export function parseLocalPreviewSourceProfile(
  value: unknown
): ModuleSourceProfile {
  const result = z
    .object({
      name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
      modules: z.array(sourceModuleId).max(128),
      availablePaidModules: z.array(sourceModuleId).max(128),
    })
    .strict()
    .parse(value);
  if (
    new Set(result.modules).size !== result.modules.length ||
    new Set(result.availablePaidModules).size !==
      result.availablePaidModules.length
  )
    throw new Error('Duplicate preview source module identity');
  return result;
}
/** Reviewed source selection is a bounded external input, never an environment or application config file. */
export function readLocalPreviewSourceProfile(
  file: string,
  expectedSha256: string
): ModuleSourceProfile {
  if (!isAbsolute(file) || !/^[a-f0-9]{64}$/.test(expectedSha256))
    throw new Error('Profile requires an absolute file and SHA-256');
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    realpathSync(file) !== resolve(file) ||
    stat.size > 32768
  )
    throw new Error('Invalid preview source profile file');
  const bytes = readFileSync(file),
    after = lstatSync(file);
  if (
    bytes.length !== stat.size ||
    stat.ino !== after.ino ||
    stat.dev !== after.dev ||
    stat.mtimeMs !== after.mtimeMs ||
    stat.ctimeMs !== after.ctimeMs ||
    createHash('sha256').update(bytes).digest('hex') !== expectedSha256
  )
    throw new Error('Preview source profile hash mismatch');
  return parseLocalPreviewSourceProfile(
    JSON.parse(bytes.toString('utf8')) as unknown
  );
}
