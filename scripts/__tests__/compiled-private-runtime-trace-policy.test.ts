// @vitest-environment node
import {
  applyCompiledRuntimeTracePolicy,
  withCompiledRuntimeTracing,
} from '../indigo/compiled-runtime-tracing';
import {
  assertNoRuntimeStorageTraces,
  withPrivateRuntimeTracing,
} from '../indigo/private-runtime-tracing';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
function put(root: string, local: string, body: string) {
  const file = path.join(root, local);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}
function fixture(privateDirectory?: string, declare = true) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(tmpdir(), 'indigo-private-policy-'))
  );
  roots.push(root);
  const base = declare
    ? withPrivateRuntimeTracing(
        {},
        { projectRoot: root, privateStorageDirectory: privateDirectory }
      )
    : {};
  const config = withCompiledRuntimeTracing(base, { projectRoot: root });
  put(root, '.next/required-server-files.json', JSON.stringify({ config }));
  return root;
}
function trace(root: string, files: string[]) {
  return put(
    root,
    '.next/server/app/page.js.nft.json',
    JSON.stringify({
      version: 1,
      files: files.map((file) =>
        path.relative(
          path.join(root, '.next/server/app'),
          path.join(root, file)
        )
      ),
    })
  );
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (
      path.dirname(root) !== fs.realpathSync(tmpdir()) ||
      !path.basename(root).startsWith('indigo-private-policy-') ||
      fs.lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unsafe owned private-policy cleanup');
    fs.rmSync(root, { recursive: true });
  }
});

it('applies declared exact private roots/descendants without reading or changing customer bytes and preserves other runtime edges', () => {
  const root = fixture('runtime/private');
  const data = put(
    root,
    '.private-storage/customer-private-object.bin',
    'Private bytes must remain in the volume'
  );
  const retained = [
    'node_modules/dep/index.js',
    'src/config/moderation/models/model.onnx',
    'src/core/database/invariants.sql',
    '.next/server/chunks/main.js',
    'public/site.js',
    '.private-storage-source/module.json',
    'runtime/private-source/safe.json',
  ];
  const file = trace(root, [
    '.private-storage',
    '.private-storage/customer-private-object.bin',
    'uploads/owned.png',
    'public/uploads/customer.png',
    'runtime/private/key',
    ...retained,
  ]);
  expect(() =>
    assertNoRuntimeStorageTraces({
      projectRoot: root,
      privateStorageDirectory: 'runtime/private',
    })
  ).toThrow('Runtime storage');
  const receipt = applyCompiledRuntimeTracePolicy({
    projectRoot: root,
    privateRuntimeStorage: { privateStorageDirectory: 'runtime/private' },
  });
  expect(receipt.privateRemovedReferences).toBe(5);
  expect(receipt.removedReferences).toBe(5);
  expect(receipt.dependencyClosureVerified).toBe(false);
  expect(JSON.stringify(receipt)).not.toContain('customer-private-object.bin');
  const output = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    files: string[];
  };
  expect(
    output.files.map((value) =>
      path
        .relative(root, path.resolve(path.dirname(file), value))
        .split(path.sep)
        .join('/')
    )
  ).toEqual(retained);
  expect(fs.readFileSync(data, 'utf8')).toBe(
    'Private bytes must remain in the volume'
  );
  expect(
    assertNoRuntimeStorageTraces({
      projectRoot: root,
      privateStorageDirectory: 'runtime/private',
    }).privateInputReferences
  ).toBe(0);
  const second = applyCompiledRuntimeTracePolicy({
    projectRoot: root,
    privateRuntimeStorage: { privateStorageDirectory: 'runtime/private' },
  });
  expect(second.removedReferences).toBe(0);
  trace(root, ['.private-storage/customer-private-object.bin']);
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: root })).toThrow(
    'Runtime storage'
  );
});

it('does not remove private references unless explicitly requested', () => {
  const root = fixture(),
    file = trace(root, ['.private-storage/secret']);
  expect(
    applyCompiledRuntimeTracePolicy({ projectRoot: root })
      .privateRemovedReferences
  ).toBeUndefined();
  expect(fs.readFileSync(file, 'utf8')).toContain('secret');
});

it('refuses undeclared volume rules without changing trace bytes', () => {
  const root = fixture(undefined, false),
    file = trace(root, ['.private-storage/secret']),
    before = fs.readFileSync(file);
  expect(() =>
    applyCompiledRuntimeTracePolicy({
      projectRoot: root,
      privateRuntimeStorage: {},
    })
  ).toThrow('not declared');
  expect(fs.readFileSync(file).equals(before)).toBe(true);
});

it.each(['src', 'scripts', 'node_modules', '.next', 'drizzle'])(
  'cannot use a declared volume to strip protected %s inputs',
  (directory) => {
    const root = fixture(directory),
      file = trace(root, [directory + '/required.bin']),
      before = fs.readFileSync(file);
    expect(() =>
      applyCompiledRuntimeTracePolicy({
        projectRoot: root,
        privateRuntimeStorage: { privateStorageDirectory: directory },
      })
    ).toThrow('overlaps');
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  }
);

it('refuses post-copy standalone output instead of blessing already copied private data', () => {
  const root = fixture(),
    file = trace(root, ['.private-storage/key']),
    before = fs.readFileSync(file);
  put(
    root,
    '.next/standalone/.private-storage/key',
    'Must not become a clean artifact'
  );
  expect(() =>
    applyCompiledRuntimeTracePolicy({
      projectRoot: root,
      privateRuntimeStorage: {},
    })
  ).toThrow('standalone');
  expect(fs.readFileSync(file).equals(before)).toBe(true);
});

it('leaves an undeclared alias for the independent audit to refuse', () => {
  const root = fixture();
  put(root, '.private-storage/key', 'Private fixture');
  fs.symlinkSync(
    path.join(root, '.private-storage'),
    path.join(root, 'undeclared-alias'),
    'junction'
  );
  const file = trace(root, ['undeclared-alias/key']);
  expect(
    applyCompiledRuntimeTracePolicy({
      projectRoot: root,
      privateRuntimeStorage: {},
    }).privateRemovedReferences
  ).toBe(0);
  expect(fs.readFileSync(file, 'utf8')).toContain('undeclared-alias');
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: root })).toThrow(
    'Runtime storage'
  );
});

it('refuses a private descendant redirected outside its declared volume', () => {
  const root = fixture();
  put(root, 'outside-source/code.js', 'Required runtime code');
  fs.mkdirSync(path.join(root, '.private-storage'));
  fs.symlinkSync(
    path.join(root, 'outside-source'),
    path.join(root, '.private-storage', 'redirect'),
    'junction'
  );
  const file = trace(root, ['.private-storage/redirect/code.js']),
    before = fs.readFileSync(file);
  expect(() =>
    applyCompiledRuntimeTracePolicy({
      projectRoot: root,
      privateRuntimeStorage: {},
    })
  ).toThrow('escaped');
  expect(fs.readFileSync(file).equals(before)).toBe(true);
});
