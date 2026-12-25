// @vitest-environment node
import type { ModuleConfig } from '../../src/core/lib/module/module-config';
import { sourceFiles } from '../indigo/import-check';
import {
  type ProfileModule,
  freeToPaidImports,
} from '../indigo/module-profile';
import { readProjectIntegrations } from '../indigo/project-integrations';
import { REGISTRY } from '../indigo/registry';
import type { SnapshotFile } from '../indigo/source-snapshot';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

it('keeps the free base, modules, tests and templates independent of paid source', async () => {
  const root = resolve(__dirname, '../..');
  const manifests: ProfileModule[] = [];
  for (const entry of REGISTRY) {
    const path = join(root, 'src', entry.id, 'module.config.ts');
    if (!existsSync(path)) continue;
    const imported: { default: ModuleConfig } = await import(
      pathToFileURL(path).href
    );
    manifests.push({
      id: entry.id,
      projectFiles: imported.default.projectFiles,
    });
  }
  // A private product has code of its own. It declares there which paid modules it needs,
  // so only the files it took over unchanged from the framework are checked.
  const own = privateFiles(root);
  const files: SnapshotFile[] = sourceFiles(root, ['src'])
    .filter((path) => !own?.(path))
    .map((path) => ({
      path,
      content: readFileSync(join(root, path)),
      executable: false,
    }));
  expect(files.length).toBeGreaterThan(1000);
  expect(freeToPaidImports(files, REGISTRY, manifests)).toEqual([]);
}, 30000);

function privateFiles(root: string) {
  if (!existsSync(join(root, 'indigo.project.json'))) return undefined;
  const list = (name: string) =>
    (
      JSON.parse(readFileSync(join(root, 'deployments', name), 'utf8')) as {
        files: { path: string; adaptedFrom?: unknown }[];
      }
    ).files;
  const overrides = list('indigo-overrides.json');
  const shared = new Set([
    ...list('indigo-source.json').map((file) => file.path),
    ...overrides.map((file) => file.path),
  ]);
  for (const file of overrides) if (file.adaptedFrom) shared.delete(file.path);
  const declared = new Set(
    readProjectIntegrations(root).flatMap((integration) =>
      integration.projectFiles.map((path) => 'src/' + path)
    )
  );
  return (path: string) =>
    !path.startsWith('src/core') && (!shared.has(path) || declared.has(path));
}
