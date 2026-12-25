// @vitest-environment node
import { createRuntimeTraceProjector } from '../indigo/runtime-trace-projection';
import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { expect, it } from 'vitest';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const source = resolve('synthetic-deleted-source'),
  deps = resolve('synthetic-deleted-dependencies');
const file = (path: string) => ({ path, bytes: 1, sha256: 'a'.repeat(64) });
function fixture() {
  return createRuntimeTraceProjector({
    roots: [
      {
        sourceDirectory: source,
        artifactDirectory: '',
        files: [file('.next/server/page.js'), file('package.json')],
        directories: ['node_modules'],
      },
      {
        sourceDirectory: deps,
        artifactDirectory: 'node_modules',
        files: [file('native/addon.node')],
      },
    ],
    aliases: [
      {
        sourcePath: resolve(deps, '../package.json'),
        file: file('package.json'),
      },
    ],
  });
}
function input(files: string[]) {
  const traceBytes = Buffer.from(JSON.stringify({ version: 1, files }));
  return {
    sourceTracePath: resolve(source, '.next/route.nft.json'),
    artifactTracePath: '.next/route.nft.json',
    traceBytes,
    traceSha256: sha(traceBytes),
  };
}
it('projects captured retained build and external native edges while preserving directory presence and metadata alias', () => {
  const refs = [
    'server/page.js',
    '../node_modules',
    resolve(deps, 'native/addon.node').replaceAll('\\', '/'),
    resolve(deps, '../package.json').replaceAll('\\', '/'),
  ];
  // NFT stores relative filesystem references, even when the original directories no longer exist.
  refs[2] = relative(
    resolve(source, '.next'),
    resolve(deps, 'native/addon.node')
  );
  refs[3] = relative(
    resolve(source, '.next'),
    resolve(deps, '../package.json')
  );
  const original = input(refs),
    result = fixture().project(original);
  expect(JSON.parse(Buffer.from(result.traceBytes).toString())).toEqual({
    version: 1,
    files: [
      'server/page.js',
      '../node_modules',
      '../node_modules/native/addon.node',
      '../package.json',
    ],
  });
  expect(result.originalSha256).toBe(original.traceSha256);
  expect(result.sha256).toBe(sha(result.traceBytes));
  expect(result.directories).toEqual(['node_modules']);
  expect(result.files.map((f) => f.path)).toEqual([
    '.next/server/page.js',
    'node_modules/native/addon.node',
    'package.json',
  ]);
});
it('never grants recursive directory closure', () =>
  expect(() =>
    fixture().project(input(['../node_modules/untraced.js']))
  ).toThrow('Uncaptured'));
it('refuses warned traces and changed hashes', () => {
  expect(() =>
    fixture().project({
      ...input(['server/page.js']),
      warnings: ['missing dependency'],
    })
  ).toThrow('Warned');
  expect(() =>
    fixture().project({
      ...input(['server/page.js']),
      traceSha256: '0'.repeat(64),
    })
  ).toThrow('hash');
});
it.each([
  '/outside.js',
  'C:/outside.js',
  '../../not-captured',
  'server/unknown.js',
  'server/%70age.js',
  'server/pa\u0000ge.js',
])('refuses unknown or unsafe edge %s', (ref) =>
  expect(() => fixture().project(input([ref]))).toThrow()
);
it('copies inventories before caller mutation', () => {
  const f = file('payload.js'),
    roots = [{ sourceDirectory: source, artifactDirectory: '', files: [f] }],
    p = createRuntimeTraceProjector({ roots });
  f.sha256 = 'b'.repeat(64);
  expect(p.project(input(['../payload.js'])).files[0]?.sha256).toBe(
    'a'.repeat(64)
  );
});
it('refuses source overlap, collisions and mismatched metadata aliases', () => {
  expect(() =>
    createRuntimeTraceProjector({
      roots: [
        { sourceDirectory: source, artifactDirectory: '', files: [] },
        {
          sourceDirectory: resolve(source, 'nested'),
          artifactDirectory: 'other',
          files: [],
        },
      ],
    })
  ).toThrow('Overlapping');
  expect(() =>
    createRuntimeTraceProjector({
      roots: [
        {
          sourceDirectory: source,
          artifactDirectory: '',
          files: [file('A.js'), file('a.js')],
        },
      ],
    })
  ).toThrow('Ambiguous');
  expect(() =>
    createRuntimeTraceProjector({
      roots: [
        {
          sourceDirectory: source,
          artifactDirectory: '',
          files: [file('package.json')],
        },
      ],
      aliases: [
        {
          sourcePath: resolve(deps, 'package.json'),
          file: { ...file('package.json'), bytes: 2 },
        },
      ],
    })
  ).toThrow('Ambiguous');
});
it('refuses invalid version, malformed UTF-8 and output escapes', () => {
  const p = fixture(),
    bytes = Buffer.from('{"version":2,"files":[]}');
  expect(() =>
    p.project({ ...input([]), traceBytes: bytes, traceSha256: sha(bytes) })
  ).toThrow();
  const invalid = Buffer.from([255]);
  expect(() =>
    p.project({ ...input([]), traceBytes: invalid, traceSha256: sha(invalid) })
  ).toThrow();
  expect(() =>
    p.project({ ...input([]), artifactTracePath: '../escape.nft.json' })
  ).toThrow();
});
