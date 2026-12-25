import { runRetainedRuntimePackagingCli } from '../indigo/retained-runtime-packaging-cli';
// @vitest-environment node
import { prepareRetainedRuntimeStage } from '../indigo/retained-runtime-stage';
import { materializeRuntimeArtifactAssembly } from '../indigo/runtime-artifact-assembly';
import type { RuntimeEntryReport } from '../indigo/runtime-entry';
import { createRuntimeTraceProjector } from '../indigo/runtime-trace-projection';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [],
  links: string[] = [];
afterEach(() => {
  for (const p of links.splice(0)) unlinkSync(p);
  for (const root of roots.splice(0)) {
    if (
      dirname(realpathSync(root)) !== realpathSync(tmpdir()) ||
      !basename(root).startsWith('indigo-retained-stage-') ||
      lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unexpected staging fixture cleanup path');
    rmSync(root, { recursive: true });
  }
});
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
function fixture() {
  const root = realpathSync(
    mkdtempSync(join(realpathSync(tmpdir()), 'indigo-retained-stage-'))
  );
  roots.push(root);
  const source = join(root, 'source');
  mkdirSync(source);
  const bodies: Record<string, string> = {
    'server.js': 'require("a"); export const synthetic = true;',
    'package.json': '{"name":"synthetic-app"}',
    '.next/BUILD_ID': 'synthetic-build',
    '.next/required-server-files.json': JSON.stringify({
      version: 1,
      config: { distDir: '.next' },
      files: ['.next/server/app-paths-manifest.json'],
    }),
    '.next/build-manifest.json': JSON.stringify({
      devFiles: [],
      polyfillFiles: [],
      lowPriorityFiles: [],
      rootMainFiles: [],
      rootMainFilesTree: {},
      pages: {},
    }),
    '.next/server/app-paths-manifest.json': JSON.stringify({
      '/page': 'app/page.js',
    }),
    '.next/server/app/page.js': 'export const syntheticPage = true;',
    'node_modules/a/index.js': 'module.exports = 1;',
    'node_modules/a/package.json': '{"name":"a","version":"1.0.0"}',
    'node_modules/a/LICENSE': 'Synthetic inert licence notice',
  };
  const files = Object.entries(bodies).map(([p, body]) => {
    const sourcePath = join(source, p);
    mkdirSync(dirname(sourcePath), { recursive: true });
    writeFileSync(sourcePath, body);
    const bytes = Buffer.from(body);
    return {
      sourcePath,
      file: { path: p, bytes: bytes.length, sha256: sha(bytes) },
    };
  });
  const traceBytes = Buffer.from(
      JSON.stringify({
        version: 1,
        files: ['server/app/page.js', '../node_modules/a/index.js'],
      })
    ),
    projection = createRuntimeTraceProjector({
      roots: [
        {
          sourceDirectory: source,
          artifactDirectory: '',
          files: files.map((f) => f.file),
        },
      ],
    }).project({
      sourceTracePath: join(source, '.next/root.nft.json'),
      artifactTracePath: '.next/root.nft.json',
      traceBytes,
      traceSha256: sha(traceBytes),
    });
  const compilation: RuntimeEntryReport = {
    formatVersion: 1,
    kind: 'runtime-entry-compile-verification-only',
    profile: 'synthetic',
    entrypoint: 'server.ts',
    target: 'bun',
    splitChunks: true,
    sourceSha256: '1'.repeat(64),
    inputs: [],
    outputs: files
      .filter((f) => f.file.path === 'server.js')
      .map((f) => f.file),
    discardedCompilerFacades: [],
    externalImports: ['a'],
    externalImportSites: [
      { from: 'server.js', specifier: 'a', kind: 'require', occurrences: 1 },
    ],
    outputImports: [],
    compilerByteAdjustments: [],
    runtimeStarted: false,
    dependencyClosureVerified: false,
    deployableArtifact: false,
  };
  const policy = {
    formatVersion: 1,
    profile: 'synthetic',
    sourceRevision: 'a'.repeat(40),
    sourceManifestSha256: 'b'.repeat(64),
    modules: ['core-base'],
    omittedModules: [],
    omittedProjectFiles: [],
    forbiddenPackages: [],
    appDirectory: '.',
    distDirectory: '.next',
    entrypoints: ['start.mjs', 'server.js'],
  };
  return {
    root,
    source,
    input: {
      stagingDirectory: join(root, 'stage'),
      policy,
      compilation,
      files,
      projections: [projection],
    },
  };
}
it('composes immutable retained inputs and genuine traces through the strict final inspector without executing code', () => {
  const f = fixture(),
    stage = prepareRetainedRuntimeStage(f.input),
    manifest = materializeRuntimeArtifactAssembly(
      stage.assembly,
      join(f.root, 'artifact')
    );
  expect(manifest.nextBuildId).toBe('synthetic-build');
  expect(
    manifest.files.some((file) => file.path === 'node_modules/a/LICENSE')
  ).toBe(true);
  expect(readFileSync(join(f.root, 'artifact/server.js'), 'utf8')).toBe(
    'require("a"); export const synthetic = true;'
  );
  expect(
    existsSync(join(stage.stagingDirectory, '.runtime-artifact-incomplete'))
  ).toBe(false);
});
it('refuses changed retained bytes and leaves an incomplete marker', () => {
  const f = fixture();
  writeFileSync(
    join(f.source, 'node_modules/a/index.js'),
    'module.exports = 2;'
  );
  expect(() => prepareRetainedRuntimeStage(f.input)).toThrow('hash');
  expect(
    existsSync(join(f.input.stagingDirectory, '.runtime-artifact-incomplete'))
  ).toBe(true);
});
it('refuses changed projected payloads and traces before creating a stage', () => {
  const f = fixture();
  const payload = f.input.files.find(
    (f) => f.file.path === 'node_modules/a/index.js'
  );
  if (!payload) throw new Error('Missing fixture payload');
  payload.file.sha256 = '0'.repeat(64);
  expect(() => prepareRetainedRuntimeStage(f.input)).toThrow('Projected');
  expect(existsSync(f.input.stagingDirectory)).toBe(false);
  const g = fixture();
  g.input.projections[0]?.traceBytes.fill(32);
  expect(() => prepareRetainedRuntimeStage(g.input)).toThrow(
    'Changed projected'
  );
});
it('refuses generated-name collisions and duplicate selections', () => {
  const f = fixture();
  const first = f.input.files[0];
  if (!first) throw new Error('Missing input');
  f.input.files.push(first);
  expect(() => prepareRetainedRuntimeStage(f.input)).toThrow('Duplicate');
  const g = fixture();
  g.input.files.push({
    sourcePath: join(g.source, 'server.js'),
    file: { ...first.file, path: 'start.mjs' },
  });
  expect(() => prepareRetainedRuntimeStage(g.input)).toThrow('collision');
});
it('refuses profile mismatch, unsafe edges and disconnected compiled outputs', () => {
  const f = fixture();
  expect(() =>
    prepareRetainedRuntimeStage({
      ...f.input,
      policy: { ...f.input.policy, profile: 'other' },
    })
  ).toThrow('Invalid');
  f.input.compilation.outputImports.push({
    from: 'server.js',
    to: 'outside.js',
    specifier: './outside.js',
  });
  expect(() => prepareRetainedRuntimeStage(f.input)).toThrow('edge');
  const g = fixture();
  const bytes = Buffer.from('export const unused=1;'),
    record = { path: 'unused.js', bytes: bytes.length, sha256: sha(bytes) };
  g.input.compilation.outputs.push(record);
  g.input.files.push({ sourcePath: join(g.source, 'unused.js'), file: record });
  expect(() => prepareRetainedRuntimeStage(g.input)).toThrow('Unreachable');
});
it('refuses overwrite and redirected copy sources', () => {
  const f = fixture();
  mkdirSync(f.input.stagingDirectory);
  expect(() => prepareRetainedRuntimeStage(f.input)).toThrow('absent');
  const g = fixture(),
    file = g.input.files.find((f) => f.file.path === 'server.js');
  if (!file) throw new Error('Missing source');
  const link = join(g.source, 'redirect.js');
  symlinkSync(file.sourcePath, link, 'file');
  links.push(link);
  file.sourcePath = link;
  expect(() => prepareRetainedRuntimeStage(g.input)).toThrow(
    'Invalid retained'
  );
});
it('does not manufacture traces for unreferenced executable dependencies', () => {
  const f = fixture(),
    body = Buffer.from('module.exports=2;'),
    file = {
      path: 'node_modules/a/hidden.js',
      bytes: body.length,
      sha256: sha(body),
    },
    sourcePath = join(f.source, file.path);
  writeFileSync(sourcePath, body);
  f.input.files.push({ sourcePath, file });
  const stage = prepareRetainedRuntimeStage(f.input);
  expect(() =>
    materializeRuntimeArtifactAssembly(stage.assembly, join(f.root, 'artifact'))
  ).toThrow('Untraced runtime dependency');
  expect(
    existsSync(join(f.root, 'artifact/.runtime-artifact-incomplete'))
  ).toBe(true);
});

function packagingJob() {
  const f = fixture(),
    trace = f.input.projections[0];
  if (!trace) throw new Error('Missing projection');
  const tracePath = join(f.root, 'original.nft.json');
  writeFileSync(tracePath, trace.traceBytes);
  const job = {
    formatVersion: 1,
    kind: 'retained-runtime-package-job',
    target: { platform: process.platform, arch: process.arch },
    policy: f.input.policy,
    compilation: f.input.compilation,
    files: f.input.files,
    roots: [
      {
        sourceDirectory: f.source,
        artifactDirectory: '',
        files: f.input.files.map((f) => f.file),
      },
    ],
    projections: [
      {
        sourceTracePath: trace.sourceTracePath,
        artifactTracePath: trace.artifactTracePath,
        tracePath,
        traceSha256: trace.sha256,
        warnings: [] as string[],
      },
    ],
  };
  const jobPath = join(f.root, 'job.json');
  const write = () => {
    const bytes = Buffer.from(JSON.stringify(job));
    writeFileSync(jobPath, bytes);
    return [
      '--input',
      jobPath,
      '--input-sha256',
      sha(bytes),
      '--staging',
      f.input.stagingDirectory,
      '--artifact',
      join(f.root, 'artifact'),
      '--receipt',
      join(f.root, 'receipt.json'),
    ];
  };
  return { ...f, job, write };
}
it('packages a hash-pinned job through the maintained CLI without source or application execution', () => {
  const f = packagingJob(),
    lines: string[] = [];
  runRetainedRuntimePackagingCli(f.write(), (line) => lines.push(line));
  const receipt = JSON.parse(
    readFileSync(join(f.root, 'receipt.json'), 'utf8')
  ) as {
    staticInspectorVerified: boolean;
    runtimeStarted: boolean;
    manifest: { nextBuildId: string };
  };
  expect(receipt.staticInspectorVerified).toBe(true);
  expect(receipt.runtimeStarted).toBe(false);
  expect(receipt.manifest.nextBuildId).toBe('synthetic-build');
  expect(lines).toHaveLength(1);
});
it('refuses changed jobs, target mismatch and warned traces before staging', () => {
  const f = packagingJob(),
    args = f.write();
  writeFileSync(join(f.root, 'job.json'), '{}');
  expect(() => runRetainedRuntimePackagingCli(args, () => {})).toThrow('hash');
  expect(existsSync(f.input.stagingDirectory)).toBe(false);
  const g = packagingJob();
  g.job.target.arch = process.arch === 'arm64' ? 'x64' : 'arm64';
  expect(() => runRetainedRuntimePackagingCli(g.write(), () => {})).toThrow(
    'target'
  );
  const h = packagingJob();
  h.job.projections[0]?.warnings.push('missing dependency');
  expect(() => runRetainedRuntimePackagingCli(h.write(), () => {})).toThrow(
    'Warned'
  );
  expect(existsSync(h.input.stagingDirectory)).toBe(false);
});
it('refuses existing outputs, overlapping sidecars and ambiguous CLI arguments', () => {
  const f = packagingJob(),
    args = f.write();
  writeFileSync(join(f.root, 'receipt.json'), 'preserve');
  expect(() => runRetainedRuntimePackagingCli(args, () => {})).toThrow(
    'absent'
  );
  expect(readFileSync(join(f.root, 'receipt.json'), 'utf8')).toBe('preserve');
  const g = packagingJob(),
    overlap = g.write();
  overlap[overlap.indexOf('--receipt') + 1] = join(
    g.input.stagingDirectory,
    'receipt.json'
  );
  expect(() => runRetainedRuntimePackagingCli(overlap, () => {})).toThrow();
  expect(() =>
    runRetainedRuntimePackagingCli(
      [...g.write(), '--input', 'duplicate'],
      () => {}
    )
  ).toThrow('Invalid');
});

function replaceServer(f: ReturnType<typeof fixture>, source: string) {
  const record = f.input.files.find((e) => e.file.path === 'server.js');
  if (!record) throw new Error('Missing fixture entry');
  const bytes = Buffer.from(source);
  writeFileSync(record.sourcePath, bytes);
  record.file.bytes = bytes.length;
  record.file.sha256 = sha(bytes);
}
it.each([
  'absent',
  'undeclared',
  'other-output',
  'untraced',
  'concealed',
  'count',
  'kind',
])(
  'checks the staged entry against real import sites and projected files (%s)',
  (kind) => {
    const f = fixture(),
      report = f.input.compilation;
    if (kind === 'concealed') {
      report.externalImports = [];
      report.externalImportSites = [];
    }
    if (kind === 'count')
      report.externalImportSites = report.externalImportSites.map((s) => ({
        ...s,
        occurrences: 2,
      }));
    if (kind === 'kind')
      report.externalImportSites = report.externalImportSites.map((s) => ({
        ...s,
        kind: 'import',
      }));
    if (kind === 'absent') report.externalImportSites = [];
    if (kind === 'undeclared') report.externalImports = [];
    if (kind === 'other-output')
      report.externalImportSites = report.externalImportSites.map((site) => ({
        ...site,
        from: 'unknown.js',
      }));
    if (kind === 'untraced') {
      const sourcePath = join(f.source, 'node_modules/a/second.js'),
        body = Buffer.from('throw new Error("never execute")');
      writeFileSync(sourcePath, body);
      f.input.files.push({
        sourcePath,
        file: {
          path: 'node_modules/a/second.js',
          bytes: body.length,
          sha256: sha(body),
        },
      });
      replaceServer(f, 'require("a/second.js");');
      report.externalImports = ['a/second.js'];
      report.externalImportSites = report.externalImportSites.map((site) => ({
        ...site,
        specifier: 'a/second.js',
      }));
    }
    expect(() => prepareRetainedRuntimeStage(f.input)).toThrow(
      kind === 'untraced' ? 'lacks a projected trace' : 'import site'
    );
    expect(
      existsSync(join(f.input.stagingDirectory, '.runtime-artifact-incomplete'))
    ).toBe(true);
  }
);

it('refuses a declared package present only in an ancestor directory', () => {
  const f = fixture();
  const dir = join(f.root, 'node_modules/ancestor-only');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.js'), 'throw new Error("must not execute")');
  const report = f.input.compilation;
  replaceServer(f, 'require("ancestor-only");');
  report.externalImports = ['ancestor-only'];
  report.externalImportSites = report.externalImportSites.map((site) => ({
    ...site,
    specifier: 'ancestor-only',
  }));
  expect(() => prepareRetainedRuntimeStage(f.input)).toThrow(
    'escaped reviewed dependencies'
  );
});

it('refuses an unreported chunk even when both entry hashes are current', () => {
  const f = fixture();
  replaceServer(f, 'require("a"); import("./lost.js");');
  expect(() => prepareRetainedRuntimeStage(f.input)).toThrow(
    'Unreported runtime chunk edge'
  );
});
