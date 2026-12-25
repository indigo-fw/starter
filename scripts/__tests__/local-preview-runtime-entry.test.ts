import {
  localPreviewMigrationEntryOption,
  localPreviewRuntimeCaptureNames,
  stagePreviewEntry,
  writeLocalPreviewRuntimeDescriptor,
} from '../indigo/local-preview-runtime-entry';
// @vitest-environment node
import {
  localPreviewRuntimeEntryOption,
  retainLocalPreviewRuntimeEntry,
} from '../indigo/local-preview-runtime-entry';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
const profile = {
  name: 'private-runtime',
  modules: ['core-chat'],
  omittedModules: [],
  omittedProjectFiles: [],
};
function fixture() {
  const artifacts = fs.realpathSync(
    fs.mkdtempSync(path.join(tmpdir(), 'indigo-runtime-capture-'))
  );
  roots.push(artifacts);
  const root = path.join(artifacts, 'application-source-fixture', 'app');
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'indigo-source-manifest.json'), '{}');
  fs.writeFileSync(
    path.join(root, 'scripts/verify-runtime-entry.ts'),
    'throw new Error("must not execute")'
  );
  const compiler = path.join(artifacts, 'bun.exe');
  fs.writeFileSync(compiler, 'fixture-not-executable');
  return {
    root,
    artifacts,
    compiler,
    sourceManifestSha256: createHash('sha256').update('{}').digest('hex'),
    compilerSha256: createHash('sha256')
      .update('fixture-not-executable')
      .digest('hex'),
  };
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (
      path.dirname(root) !== fs.realpathSync(tmpdir()) ||
      !path.basename(root).startsWith('indigo-runtime-capture-') ||
      fs.lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unsafe runtime capture fixture cleanup');
    fs.rmSync(root, { recursive: true });
  }
});
it('keeps retention absent by default and requires explicit compiled mode', () => {
  expect(localPreviewRuntimeEntryOption(undefined, false)).toBeUndefined();
  const f = fixture(),
    options = {
      compilerExecutable: f.compiler,
      compilerSha256: f.compilerSha256,
      profile,
    };
  expect(() => localPreviewRuntimeEntryOption(options, false)).toThrow(
    /explicit compiled/
  );
  expect(localPreviewRuntimeEntryOption(options, true)).toEqual(options);
});
it.each(['relative', ''])(
  'refuses nonabsolute compiler selection %s',
  (compilerExecutable) =>
    expect(() =>
      localPreviewRuntimeEntryOption(
        { compilerExecutable, compilerSha256: 'a'.repeat(64), profile },
        true
      )
    ).toThrow()
);
it('refuses ambiguous modules and unowned omission paths', () => {
  const f = fixture(),
    base = {
      compilerExecutable: f.compiler,
      compilerSha256: f.compilerSha256,
      profile,
    };
  expect(() =>
    localPreviewRuntimeEntryOption(
      { ...base, profile: { ...profile, omittedModules: ['core-chat'] } },
      true
    )
  ).toThrow(/Ambiguous/);
  expect(() =>
    localPreviewRuntimeEntryOption(
      {
        ...base,
        profile: { ...profile, omittedProjectFiles: ['../other.ts'] },
      },
      true
    )
  ).toThrow();
});
it('refuses compiler hash mismatch before descriptors or subprocesses', async () => {
  const f = fixture();
  await expect(
    retainLocalPreviewRuntimeEntry({
      ...f,
      revision: 'a'.repeat(40),
      options: {
        compilerExecutable: f.compiler,
        compilerSha256: '0'.repeat(64),
        profile,
      },
    })
  ).rejects.toThrow(/compiler hash mismatch/);
  expect(fs.existsSync(path.join(f.root, 'profile-verification.json'))).toBe(
    false
  );
  expect(fs.existsSync(path.join(f.artifacts, 'compiled-server'))).toBe(false);
});
it('refuses source manifest drift and owner checkout paths before compilation', async () => {
  const f = fixture(),
    options = {
      compilerExecutable: f.compiler,
      compilerSha256: f.compilerSha256,
      profile,
    };
  await expect(
    retainLocalPreviewRuntimeEntry({
      ...f,
      revision: 'a'.repeat(40),
      sourceManifestSha256: 'b'.repeat(64),
      options,
    })
  ).rejects.toThrow(/manifest mismatch/);
  await expect(
    retainLocalPreviewRuntimeEntry({
      ...f,
      root: f.artifacts,
      revision: 'a'.repeat(40),
      options,
    })
  ).rejects.toThrow(/owned preview/);
});
it('does not overwrite a retained output directory', async () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.artifacts, 'compiled-server'));
  await expect(
    retainLocalPreviewRuntimeEntry({
      ...f,
      revision: 'a'.repeat(40),
      options: {
        compilerExecutable: f.compiler,
        compilerSha256: f.compilerSha256,
        profile,
      },
    })
  ).rejects.toThrow(/must be absent/);
  expect(fs.existsSync(path.join(f.root, 'profile-verification.json'))).toBe(
    false
  );
});

it('binds paired migration capture to the same compiler and allows only the two fixed entry layouts', () => {
  const f = fixture(),
    options = {
      compilerExecutable: f.compiler,
      compilerSha256: f.compilerSha256,
      profile,
    };
  expect(localPreviewMigrationEntryOption(undefined, undefined)).toBe(false);
  expect(localPreviewMigrationEntryOption(false, undefined)).toBe(false);
  expect(localPreviewMigrationEntryOption(true, options)).toBe(true);
  expect(() => localPreviewMigrationEntryOption(true, undefined)).toThrow(
    'verified server'
  );
  expect(localPreviewRuntimeCaptureNames(undefined)).toEqual({
    entrypoint: 'server.ts',
    output: 'compiled-server',
    receipt: 'runtime-entry.json',
    failure: 'runtime-entry-failure.json',
  });
  expect(localPreviewRuntimeCaptureNames('migration')).toEqual({
    entrypoint: 'src/scripts/migrate.ts',
    output: 'compiled-operator',
    receipt: 'operator-runtime-entry.json',
    failure: 'operator-runtime-entry-failure.json',
  });
  for (const entry of ['server', '../migrate.ts', true, null])
    expect(() => localPreviewRuntimeCaptureNames(entry)).toThrow('Unknown');
});
it('reuses only an identical regular server descriptor, never overwriting source evidence', () => {
  const f = fixture(),
    file = path.join(f.root, 'profile-verification.json'),
    text = '{"profile":"fixture"}\n';
  expect(() => writeLocalPreviewRuntimeDescriptor(file, text, true)).toThrow();
  writeLocalPreviewRuntimeDescriptor(file, text, false);
  expect(() =>
    writeLocalPreviewRuntimeDescriptor(file, text, true)
  ).not.toThrow();
  expect(() => writeLocalPreviewRuntimeDescriptor(file, text, false)).toThrow();
  expect(() =>
    writeLocalPreviewRuntimeDescriptor(file, text + ' ', true)
  ).toThrow('must equal');
  expect(fs.readFileSync(file, 'utf8')).toBe(text);
});
it('refuses an existing migration output before compiling or changing the paired descriptor', async () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.artifacts, 'compiled-operator'));
  await expect(
    retainLocalPreviewRuntimeEntry({
      ...f,
      revision: 'a'.repeat(40),
      entry: 'migration',
      options: {
        compilerExecutable: f.compiler,
        compilerSha256: f.compilerSha256,
        profile,
      },
    })
  ).rejects.toThrow('must be absent');
  expect(fs.existsSync(path.join(f.root, 'profile-verification.json'))).toBe(
    false
  );
});

it('refuses changed receipts, non-owned source and mismatched compiled inputs before copying', () => {
  const f = fixture();
  const input = {
    root: f.root,
    artifacts: f.artifacts,
    entry: 'migration' as const,
    sourceSha256: '0'.repeat(64),
    receiptSha256: '1'.repeat(64),
  };
  expect(() => stagePreviewEntry({ ...input, root: f.artifacts })).toThrow(
    'owned'
  );
  const out = path.join(f.artifacts, 'compiled-operator', 'src', 'scripts');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(path.join(f.root, 'src/scripts'), { recursive: true });
  const source = path.join(out, 'migrate.js');
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const report = {
    formatVersion: 1,
    kind: 'runtime-entry-compile-verification-only',
    profile: 'installed',
    entrypoint: 'src/scripts/migrate.ts',
    target: 'bun',
    splitChunks: true,
    sourceSha256: input.sourceSha256,
    inputs: [],
    outputs: [
      { path: 'src/scripts/migrate.js', bytes: 3, sha256: hash('one') },
    ],
    discardedCompilerFacades: [],
    externalImports: [],
    externalImportSites: [],
    outputImports: [],
    compilerByteAdjustments: [],
    runtimeStarted: false,
    dependencyClosureVerified: false,
    deployableArtifact: false,
  };
  const body = JSON.stringify({ runtimeEntry: report });
  fs.writeFileSync(path.join(f.artifacts, 'operator-runtime-entry.json'), body);
  expect(() => stagePreviewEntry(input)).toThrow('Changed');
  input.receiptSha256 = hash(body);
  expect(() =>
    stagePreviewEntry({ ...input, sourceSha256: 'f'.repeat(64) })
  ).toThrow('Mismatched');
  fs.writeFileSync(source, 'two');
  expect(() => stagePreviewEntry(input)).toThrow('Changed');
  fs.writeFileSync(source, 'one');
  expect(stagePreviewEntry(input)).toBe('src/scripts/migrate.js');
  expect(
    fs.readFileSync(path.join(f.root, 'src/scripts/migrate.js'), 'utf8')
  ).toBe('one');
  expect(() => stagePreviewEntry(input)).toThrow('collision');
});
