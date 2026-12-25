import type { CompiledRuntimeTracePolicyReceipt } from './compiled-runtime-tracing';
import { isCompiledRuntimeExcludedPath } from './compiled-runtime-tracing';
import type { ResolvedSourceProfile } from './module-profile';
import { traceProductionServer } from './production-server-trace';
import { prepareRetainedRuntimeStage } from './retained-runtime-stage';
import { verifyRuntimeArtifactManifest } from './runtime-artifact';
import { materializeRuntimeArtifactAssembly } from './runtime-artifact-assembly';
import { runtimeEntryReportSchema } from './runtime-entry-report';
import {
  type RuntimeProjectionFile,
  createRuntimeTraceProjector,
} from './runtime-trace-projection';
import { type SnapshotPlan, assertSnapshotPath } from './source-snapshot';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const digest = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const local = (root: string, file: string) =>
  relative(root, file).split(sep).join('/');
const prefix = 'node_modules/';
const data =
  /^(?:locales\/build\/.+\.json|src\/brand\/.+\.svg|src\/core(?:-[a-z0-9]+)*\/database\/[^/]+\.sql|src\/core-[^/]+\/docs\/.+\.mdx|docs\/.+\.mdx|content\/.+\.(?:md|mdx)|emails\/.+\.(?:mjml|html|hbs|json))$/;
export function isDetachedRuntimeData(path: string) {
  return (
    data.test(path) &&
    !isCompiledRuntimeExcludedPath(path) &&
    !path.startsWith('docs/archive/') &&
    !path.includes('/__tests__/')
  );
}
const nft = z
  .object({
    version: z.literal(1),
    files: z.array(z.string().min(1).max(4096)).max(100000),
  })
  .strict();
function read(file: string, maxBytes = 32 * 1024 * 1024) {
  const s = lstatSync(file);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    s.size > maxBytes ||
    realpathSync(file) !== file
  )
    throw Error('Invalid detached preview file');
  const bytes = readFileSync(file);
  if (bytes.length !== s.size) throw Error('Detached preview input changed');
  return bytes;
}
export function assertDetachedPreviewParent(work: string) {
  if (realpathSync(work) !== work || !lstatSync(work).isDirectory())
    throw Error('Expected canonical preview work directory');
  for (let dir = work; ; dir = dirname(dir)) {
    if (
      existsSync(join(dir, 'node_modules')) ||
      readdirSync(dir).some((f) => f.toLowerCase() === 'node_modules')
    )
      throw Error('Detached preview must have no ancestor installation');
    if (dir === dirname(dir)) break;
  }
}
export function verifyFrontendTraceBytes(
  bytes: Buffer,
  record: { sha256: string; preservedReferences: number }
) {
  if (digest(bytes) !== record.sha256) throw Error('Frontend trace changed');
  const parsed = nft.parse(JSON.parse(bytes.toString('utf8')) as unknown);
  if (parsed.files.length !== record.preservedReferences)
    throw Error('Frontend trace length changed');
  return parsed.files;
}
export function assembleDetachedPreview(input: {
  project: string;
  artifacts: string;
  root: string;
  profile: ResolvedSourceProfile;
  manifest: SnapshotPlan['manifest'];
  receiptSha256: string;
  traces: CompiledRuntimeTracePolicyReceipt;
  traceCount: number;
}) {
  const { project, root, manifest, profile, artifacts } = input,
    work = dirname(root);
  assertDetachedPreviewParent(work);
  if (
    dirname(work) !== artifacts ||
    !/^application-source-[a-zA-Z0-9]+$/.test(relative(artifacts, work)) ||
    join(work, 'app') !== root ||
    realpathSync(root) !== root ||
    realpathSync(project) !== project
  )
    throw Error('Unexpected detached preview roots');
  const source = read(join(root, 'indigo-source-manifest.json')),
    receipt = read(join(artifacts, 'runtime-entry.json'));
  if (
    digest(receipt) !== input.receiptSha256 ||
    digest(Buffer.from(JSON.stringify(manifest.files))) !== manifest.digest
  )
    throw Error('Preview compiler or source evidence changed');
  const { runtimeEntry: compilation } = z
    .object({
      revision: z.literal(manifest.revision),
      sourceManifestSha256: z.literal(digest(source)),
      runtimeEntry: runtimeEntryReportSchema.safeExtend({
        profile: z.literal(profile.name),
        entrypoint: z.literal('server.ts'),
        splitChunks: z.literal(true),
      }),
    })
    .parse(JSON.parse(receipt.toString('utf8')) as unknown);
  const dependencies = join(project, 'node_modules'),
    linked = join(root, 'node_modules');
  if (
    realpathSync(linked) !== dependencies ||
    !lstatSync(linked).isSymbolicLink()
  )
    throw Error('Preview dependency source changed');
  const originals = new Map(manifest.files.map((f) => [f.path, f]));
  const files = new Map<string, RuntimeProjectionFile>(),
    directories = new Set<string>();
  const proof = new Map(input.traces.traces.map((t) => [t.path, t]));
  if (
    !proof.size ||
    proof.size !== input.traceCount ||
    proof.size !== input.traces.traces.length ||
    proof.size > 1023
  )
    throw Error('Incomplete frontend trace inventory');
  const traces: {
    sourceTracePath: string;
    artifactTracePath: string;
    traceBytes: Buffer;
  }[] = [];
  let total = 0;
  function visit(p: string) {
    assertSnapshotPath(p);
    if (
      p.split('/').length > 64 ||
      directories.size + files.size > 100000 ||
      isCompiledRuntimeExcludedPath(p) ||
      p.startsWith('docs/archive/') ||
      p.includes('/__tests__/') ||
      p.startsWith('scripts/test-fixtures/')
    )
      throw Error('Invalid preview payload: ' + p);
    const file = join(root, p),
      s = lstatSync(file);
    if (s.isSymbolicLink() || realpathSync(file) !== file)
      throw Error('Redirected preview payload');
    if (s.isDirectory()) {
      directories.add(p);
      for (const n of readdirSync(file).sort()) {
        if (
          p === '.next' &&
          [
            'cache',
            'types',
            'dev',
            'build',
            'trace',
            'trace-build',
            'standalone',
          ].includes(n)
        )
          continue;
        visit(p + '/' + n);
      }
      return;
    }
    if ((total += s.size) > 2 * 1024 * 1024 * 1024)
      throw Error('Preview byte limit exceeded');
    if (p.endsWith('.nft.json')) {
      if (!proof.has(p)) throw Error('Unexpected frontend trace');
      traces.push({
        sourceTracePath: file,
        artifactTracePath: p,
        traceBytes: read(file),
      });
      return;
    }
    const bytes = read(file, 128 * 1024 * 1024);
    const record = { path: p, bytes: bytes.length, sha256: digest(bytes) };
    const original = originals.get(p);
    if (
      !p.startsWith('.next/') &&
      (!original ||
        record.sha256 !== original.sha256 ||
        record.bytes !== original.bytes)
    )
      throw Error('Unbound project data: ' + p);
    files.set(p, record);
  }
  visit('.next');
  visit('public');
  visit('package.json');
  for (const p of originals.keys())
    if (isDetachedRuntimeData(p) && !files.has(p)) visit(p);
  const pkg = files.get('package.json');
  if (!pkg || traces.length !== proof.size)
    throw Error('Incomplete detached frontend');
  const frontend = new Set<string>(),
    nativeDirs = new Set<string>(),
    logical = new Set<string>(),
    physical = new Set<string>();
  for (const t of traces) {
    const record = proof.get(t.artifactTracePath);
    if (!record) throw Error('Missing trace evidence');
    for (const ref of verifyFrontendTraceBytes(t.traceBytes, record)) {
      const file = resolve(dirname(t.sourceTracePath), ref);
      if (file === join(project, 'package.json')) continue;
      if (file === linked) {
        directories.add('node_modules');
        continue;
      }
      if (
        file.startsWith(dependencies + sep) ||
        file.startsWith(linked + sep)
      ) {
        const direct = file.startsWith(dependencies + sep);
        const p = local(direct ? dependencies : linked, file);
        assertSnapshotPath(p);
        (direct ? physical : logical).add(p);
        if (frontend.has(p) || nativeDirs.has(p)) continue;
        const canonical = join(dependencies, p);
        if (realpathSync(canonical) !== canonical)
          throw Error('Redirected dependency input');
        (lstatSync(canonical).isDirectory() ? nativeDirs : frontend).add(p);
        continue;
      }
      if (!file.startsWith(root + sep))
        throw Error('Outside frontend trace root');
      const p = local(root, file);
      if (files.has(p) || directories.has(p)) continue;
      if (lstatSync(file).isDirectory() && realpathSync(file) === file) {
        directories.add(p);
        continue;
      }
      if (
        !originals.has(p) ||
        !(
          /\.(json|jpg|webp)$/.test(p) ||
          p.startsWith('src/config/moderation/models/')
        )
      )
        throw Error('Unclassified frontend file: ' + p);
      visit(p);
    }
  }
  const { selection, traceFiles, snapshotFiles } = traceProductionServer({
    project,
    compilation,
    frontend,
    packageSha256: pkg.sha256,
  });
  for (const p of traceFiles)
    if (p.startsWith(prefix)) physical.add(p.slice(prefix.length));
  traces.push({
    sourceTracePath: join(project, 'backend.nft.json'),
    artifactTracePath: 'backend.nft.json',
    traceBytes: Buffer.from(JSON.stringify({ version: 1, files: traceFiles })),
  });
  const selected = selection.files;
  const inventory = selected.map((f) => ({ ...f, path: prefix + f.path }));
  const records = [
    ...[...files.values()].map((file) => ({
      file,
      sourcePath: join(root, file.path),
    })),
    ...inventory.map((file) => ({
      file,
      sourcePath: join(project, file.path),
    })),
    ...compilation.outputs.map((file) => ({
      file,
      sourcePath: join(artifacts, 'compiled-server', file.path),
    })),
  ];
  const projector = createRuntimeTraceProjector({
    roots: [
      {
        sourceDirectory: root,
        artifactDirectory: '',
        files: [
          ...files.values(),
          ...inventory.filter((f) => logical.has(f.path.slice(prefix.length))),
        ],
        directories: [
          ...directories,
          ...[...nativeDirs]
            .filter((p) => logical.has(p))
            .map((p) => prefix + p),
        ],
      },
      {
        sourceDirectory: dependencies,
        artifactDirectory: 'node_modules',
        files: selected.filter((f) => !logical.has(f.path)),
        directories: [...nativeDirs].filter((p) => !logical.has(p)),
      },
    ],
    aliases: [
      { sourcePath: join(project, 'package.json'), file: pkg },
      ...inventory
        .filter(
          (f) =>
            logical.has(f.path.slice(prefix.length)) &&
            physical.has(f.path.slice(prefix.length))
        )
        .map((file) => ({ sourcePath: join(project, file.path), file })),
    ],
  });
  const projections = traces.map((t) =>
    projector.project({ ...t, traceSha256: digest(t.traceBytes) })
  );
  const policy = {
    formatVersion: 1,
    profile: profile.name,
    sourceRevision: manifest.revision,
    sourceManifestSha256: manifest.digest,
    modules: profile.modules,
    omittedModules: profile.omittedModules,
    omittedProjectFiles: profile.omittedProjectFiles,
    forbiddenPackages: [],
    appDirectory: '.',
    distDirectory: '.next',
    entrypoints: ['server.js', 'start.mjs'],
  };
  const stage = prepareRetainedRuntimeStage({
    stagingDirectory: join(work, 'stage'),
    policy,
    compilation,
    files: records,
    projections,
  });
  const directory = join(work, 'detached');
  const result = materializeRuntimeArtifactAssembly(stage.assembly, directory);
  verifyRuntimeArtifactManifest(directory, policy, result);
  assertDetachedPreviewParent(work);
  const summary = {
    files: result.files.length,
    bytes: stage.bytes,
    digest: result.digest,
    snapshotFiles,
    selectedFiles: selected.length,
    snapshotDigest: selection.snapshotDigest,
    selectionDigest: selection.digest,
    frontendTraces: proof.size,
    backendTraceSha256: projections.at(-1)?.sha256,
    deployableArtifact: false as const,
  };
  writeFileSync(
    join(artifacts, 'detached-preview.json'),
    JSON.stringify({ summary, policy, manifest: result }) + '\n',
    { flag: 'wx' }
  );
  return { directory, summary };
}
