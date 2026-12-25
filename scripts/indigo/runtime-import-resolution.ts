import {
  MAX_INSTALLED_DEPENDENCY_FILE_BYTES,
  MAX_SELECTED_DEPENDENCY_FILE_BYTES,
} from './installed-dependency-snapshot';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { z } from 'zod';

const absolute = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => path.isAbsolute(value) && path.resolve(value) === value);
const local = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (value) =>
      !/[\\:\x00-\x1f]/.test(value) &&
      !value.startsWith('/') &&
      value.split('/').every((part) => part && part !== '.' && part !== '..')
  );
const site = z
  .object({
    specifier: z.string().min(1).max(4096),
    kind: z.enum(['import', 'require', 'dynamic-import', 'require-resolve']),
  })
  .strict();
const manifestSchema = z
  .object({
    formatVersion: z.literal(1),
    kind: z.literal('installed-dependency-snapshot'),
    mode: z.enum(['runtime', 'build']),
    files: z
      .array(
        z
          .object({
            path: local,
            bytes: z
              .number()
              .int()
              .min(0)
              .max(MAX_INSTALLED_DEPENDENCY_FILE_BYTES),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict()
      )
      .min(1)
      .max(100000),
  })
  .passthrough();
export interface RuntimeImportResolution {
  specifier: string;
  kind: z.infer<typeof site>['kind'];
  path: string;
  bunBuiltin?: true;
  coveredByFrontend?: boolean;
}
function verifyFile(file: string, expected: { bytes: number; sha256: string }) {
  assert.ok(
    expected.bytes <= MAX_SELECTED_DEPENDENCY_FILE_BYTES,
    'Selected runtime dependency exceeds its existing file limit'
  );
  const before = lstatSync(file);
  assert.ok(
    before.isFile() &&
      !before.isSymbolicLink() &&
      realpathSync(file) === file &&
      before.size === expected.bytes
  );
  const fd = openSync(file, 'r');
  try {
    const opened = fstatSync(fd);
    assert.equal(opened.ino, before.ino);
    assert.equal(opened.dev, before.dev);
    assert.equal(opened.size, before.size);
    const bytes = readFileSync(fd),
      after = fstatSync(fd);
    assert.equal(bytes.length, expected.bytes);
    assert.equal(after.size, opened.size);
    assert.equal(after.mtimeMs, opened.mtimeMs);
    assert.equal(after.ctimeMs, opened.ctimeMs);
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      expected.sha256
    );
  } finally {
    closeSync(fd);
  }
}
/** Resolves metadata and authenticates selected implementation bytes without importing package code. No graph, tracing, platform or runtime capability is issued. */
export function resolveRuntimeImportSites(input: {
  dependencies: string;
  manifest: unknown;
  sites: unknown;
  covered: readonly string[];
}): RuntimeImportResolution[] {
  const dependencies = absolute.parse(input.dependencies),
    manifest = manifestSchema.parse(input.manifest);
  assert.equal(realpathSync(dependencies), dependencies);
  assert.equal(lstatSync(dependencies).isSymbolicLink(), false);
  assert.equal(path.basename(dependencies), 'node_modules');
  const known = new Map(manifest.files.map((file) => [file.path, file]));
  assert.equal(known.size, manifest.files.length);
  const folded = manifest.files.map((file) => file.path.toLowerCase());
  assert.equal(new Set(folded).size, folded.length);
  const source = z.array(site).max(20000).parse(input.sites),
    covered = new Set(z.array(absolute).max(100000).parse(input.covered)),
    require = createRequire(
      path.join(path.dirname(dependencies), 'package.json')
    ),
    pairs = new Map<string, z.infer<typeof site>>();
  for (const value of source) {
    if (isBuiltin(value.specifier) || value.specifier.startsWith('bun:'))
      continue;
    assert.ok(
      !path.isAbsolute(value.specifier) &&
        !value.specifier.startsWith('.') &&
        !value.specifier.includes('\\') &&
        !value.specifier.includes(':'),
      'Only package imports may be resolved'
    );
    pairs.set(JSON.stringify([value.kind, value.specifier]), value);
  }
  assert.ok(pairs.size <= 4096);
  return [...pairs.values()].map((value) => {
    const resolved = ['require', 'require-resolve'].includes(value.kind)
      ? require.resolve(value.specifier)
      : (() => {
          if (typeof Bun === 'undefined')
            throw Error(
              'Compiled import resolution requires the explicitly selected Bun host'
            );
          return Bun.resolveSync(value.specifier, path.dirname(dependencies));
        })();
    if (resolved === 'ws') {
      assert.equal(value.specifier, 'ws');
      return { ...value, path: resolved, bunBuiltin: true };
    }
    const relative = path.relative(dependencies, resolved);
    assert.ok(
      path.isAbsolute(resolved) &&
        relative &&
        relative !== '..' &&
        !relative.startsWith('..' + path.sep) &&
        !path.isAbsolute(relative),
      'External import escaped reviewed dependencies'
    );
    const expected = known.get(relative.split(path.sep).join('/'));
    assert.ok(
      expected,
      'Resolved import is absent from the reviewed dependency manifest'
    );
    verifyFile(resolved, expected);
    return {
      ...value,
      path: resolved,
      coveredByFrontend: covered.has(resolved),
    };
  });
}
