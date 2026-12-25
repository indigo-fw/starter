import {
  MAX_INSTALLED_DEPENDENCY_FILE_BYTES,
  MAX_SELECTED_DEPENDENCY_FILE_BYTES,
} from '../indigo/installed-dependency-snapshot';
import { resolveRuntimeImportSites } from '../indigo/runtime-import-resolution';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const scratch = path.resolve(import.meta.dirname, '../../.agent-tmp');
fs.mkdirSync(scratch, { recursive: true });
const roots: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(scratch, 'runtime-import-resolution-'));
  roots.push(root);
  const dependencies = path.join(root, 'node_modules'),
    directory = path.join(dependencies, 'indigo-resolution-fixture'),
    entry = path.join(directory, 'index.js');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ private: true })
  );
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name: 'indigo-resolution-fixture',
      version: '1.0.0',
      main: 'index.js',
    })
  );
  fs.writeFileSync(
    entry,
    "throw Error('Package implementation must never execute');\n"
  );
  const bytes = fs.readFileSync(entry),
    manifest = {
      formatVersion: 1,
      kind: 'installed-dependency-snapshot',
      mode: 'build',
      files: [
        {
          path: 'indigo-resolution-fixture/index.js',
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    };
  return { root, dependencies, entry, manifest };
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (
      !root.startsWith(scratch + path.sep + 'runtime-import-resolution-') ||
      fs.realpathSync(root) !== root
    )
      throw Error('Owned resolution cleanup refused');
    fs.rmSync(root, { recursive: true, force: false });
  }
});
it('resolves Node require without loading package code and deduplicates identical sites', () => {
  const f = fixture(),
    sites = [
      { specifier: 'indigo-resolution-fixture', kind: 'require' },
      { specifier: 'indigo-resolution-fixture', kind: 'require' },
    ];
  expect(
    resolveRuntimeImportSites({
      dependencies: f.dependencies,
      manifest: f.manifest,
      sites,
      covered: [f.entry],
    })
  ).toEqual([
    {
      specifier: 'indigo-resolution-fixture',
      kind: 'require',
      path: f.entry,
      coveredByFrontend: true,
    },
  ]);
});
it('refuses a changed implementation and unrecorded or case-aliased files', () => {
  const f = fixture(),
    base = {
      dependencies: f.dependencies,
      sites: [{ specifier: 'indigo-resolution-fixture', kind: 'require' }],
      covered: [],
    };
  expect(() =>
    resolveRuntimeImportSites({
      ...base,
      manifest: { ...f.manifest, files: [] },
    })
  ).toThrow();
  expect(() =>
    resolveRuntimeImportSites({
      ...base,
      manifest: {
        ...f.manifest,
        files: [
          ...f.manifest.files,
          ...f.manifest.files.map((file) => ({
            ...file,
            path: file.path.toUpperCase(),
          })),
        ],
      },
    })
  ).toThrow();
  fs.appendFileSync(f.entry, '// changed\n');
  expect(() =>
    resolveRuntimeImportSites({ ...base, manifest: f.manifest })
  ).toThrow();
});
it('refuses ancestor resolution and arbitrary paths while excluding actual builtins', () => {
  const f = fixture(),
    base = { dependencies: f.dependencies, manifest: f.manifest, covered: [] };
  for (const specifier of [
    'zod',
    f.entry,
    '../outside.js',
    'https://provider.invalid/module.js',
  ])
    expect(() =>
      resolveRuntimeImportSites({
        ...base,
        sites: [{ specifier, kind: 'require' }],
      })
    ).toThrow();
  expect(
    resolveRuntimeImportSites({
      ...base,
      sites: [
        { specifier: 'node:fs', kind: 'import' },
        { specifier: 'bun:jsc', kind: 'import' },
      ],
    })
  ).toEqual([]);
});
it('keeps the existing build inventory and selected runtime file limits distinct', () => {
  const f = fixture(),
    base = {
      dependencies: f.dependencies,
      sites: [{ specifier: 'indigo-resolution-fixture', kind: 'require' }],
      covered: [],
    };
  expect(MAX_INSTALLED_DEPENDENCY_FILE_BYTES).toBe(256 * 1024 * 1024);
  expect(MAX_SELECTED_DEPENDENCY_FILE_BYTES).toBe(128 * 1024 * 1024);
  const inventory = {
    ...f.manifest,
    files: [
      ...f.manifest.files,
      {
        path: 'unused-swc/compiler.node',
        bytes: 136700928,
        sha256: 'a'.repeat(64),
      },
    ],
  };
  expect(
    resolveRuntimeImportSites({ ...base, manifest: inventory })
  ).toHaveLength(1);
  const tooLarge = {
    ...f.manifest,
    files: f.manifest.files.map((file) => ({ ...file, bytes: 136700928 })),
  };
  expect(() =>
    resolveRuntimeImportSites({ ...base, manifest: tooLarge })
  ).toThrow(/existing file limit/);
});
