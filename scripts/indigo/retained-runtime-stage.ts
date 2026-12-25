import { compiledRuntimeLauncher } from './compiled-runtime-launcher';
import { emittedRuntimeImports } from './emitted-runtime-imports';
import { parseRuntimeArtifactPolicy } from './runtime-artifact';
import {
  type RuntimeArtifactAssembly,
  captureRuntimeArtifactAssembly,
} from './runtime-artifact-assembly';
import type { RuntimeEntryReport } from './runtime-entry';
import { MAX_RUNTIME_ENTRY_OUTPUTS } from './runtime-entry-limits';
import { resolveRuntimeImportSites } from './runtime-import-resolution';
import type {
  RuntimeProjectionFile,
  RuntimeTraceProjection,
} from './runtime-trace-projection';
import { assertSnapshotPath } from './source-snapshot';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { z } from 'zod';

const hash = (value: Uint8Array | string) =>
  createHash('sha256').update(value).digest('hex');
const fileSchema = z
  .object({
    path: z.string().min(1).max(2048),
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(128 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const marker = '.runtime-artifact-incomplete';
function directory(value: string) {
  const p = resolve(value),
    s = lstatSync(p);
  if (!s.isDirectory() || s.isSymbolicLink() || realpathSync(p) !== p)
    throw new Error('Runtime staging directories must be canonical');
  return p;
}
function regular(value: string, expected: RuntimeProjectionFile) {
  if (!isAbsolute(value) || value !== resolve(value))
    throw new Error('Runtime copy source must be absolute');
  const s = lstatSync(value);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    realpathSync(value) !== value ||
    s.size !== expected.bytes
  )
    throw new Error('Invalid retained runtime input: ' + expected.path);
  const stamp = (s: Stats) =>
    [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(':');
  const fd = openSync(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (stamp(fstatSync(fd)) !== stamp(s))
      throw new Error('Runtime input changed');
    const bytes = readFileSync(fd);
    if (
      hash(bytes) !== expected.sha256 ||
      stamp(fstatSync(fd)) !== stamp(s) ||
      stamp(lstatSync(value)) !== stamp(s) ||
      realpathSync(value) !== value
    )
      throw new Error(
        'Runtime input hash or identity changed: ' + expected.path
      );
    return bytes;
  } finally {
    closeSync(fd);
  }
}
// The file inspector checks each shipped dependency has trace coverage. Check
// the opposite direction too: every emitted external import must resolve here.
function checkServerDependencies(
  root: string,
  report: RuntimeEntryReport,
  files: readonly RuntimeProjectionFile[],
  projections: readonly RuntimeTraceProjection[]
) {
  const declared = new Set(report.externalImports),
    observed = new Set<string>(),
    outputs = new Set(report.outputs.map((f) => f.path));
  const sites = report.externalImportSites.map(
    ({ from, specifier, kind, occurrences }) => {
      if (
        !outputs.has(from) ||
        !Number.isSafeInteger(occurrences) ||
        occurrences < 1 ||
        !declared.has(specifier)
      )
        throw new Error('Unbound runtime import site');
      observed.add(specifier);
      return { specifier, kind };
    }
  );
  if (
    declared.size !== report.externalImports.length ||
    declared.size !== observed.size
  )
    throw new Error('Incomplete runtime import sites');
  const sourceSites: string[] = [],
    sourceEdges = new Set<string>();
  for (const output of report.outputs) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      regular(join(root, output.path), output)
    );
    for (const entry of emittedRuntimeImports(output.path, text)) {
      const { specifier, kind, occurrences } = entry;
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        sourceEdges.add(JSON.stringify([output.path, specifier]));
      } else {
        sourceSites.push(
          JSON.stringify([output.path, specifier, kind, occurrences])
        );
      }
    }
  }
  const expectedSites = report.externalImportSites.map((s) =>
    JSON.stringify([s.from, s.specifier, s.kind, s.occurrences])
  );
  if (
    JSON.stringify(expectedSites.sort()) !== JSON.stringify(sourceSites.sort())
  )
    throw new Error('Emitted runtime import sites differ from compilation');
  for (const edge of report.outputImports)
    if (!sourceEdges.delete(JSON.stringify([edge.from, edge.specifier])))
      throw new Error('Unexpected runtime chunk edge');
  if (sourceEdges.size) throw new Error('Unreported runtime chunk edge');
  if (!sites.length) return;
  const dependencies = join(root, 'node_modules');
  const prefix = 'node_modules/';
  const manifest = {
    formatVersion: 1,
    kind: 'installed-dependency-snapshot',
    mode: 'runtime',
    files: files
      .filter((f) => f.path.startsWith(prefix))
      .map((f) => ({ ...f, path: f.path.slice(prefix.length) })),
  };
  const covered = new Set<string>();
  for (const projection of projections)
    for (const file of projection.files) {
      if (file.path.startsWith(prefix)) covered.add(join(root, file.path));
    }
  const resolved = resolveRuntimeImportSites({
    dependencies,
    manifest,
    sites,
    covered: [...covered],
  });
  if (resolved.some((site) => !site.bunBuiltin && !site.coveredByFrontend))
    throw new Error('Resolved runtime import lacks a projected trace');
}

/** Compose retained, independently verified compiler/build/trace inputs. Never compiles, runs, migrates, installs or deploys. */
export function prepareRetainedRuntimeStage(input: {
  readonly stagingDirectory: string;
  readonly policy: unknown;
  readonly compilation: RuntimeEntryReport;
  readonly files: readonly {
    readonly sourcePath: string;
    readonly file: RuntimeProjectionFile;
  }[];
  readonly projections: readonly RuntimeTraceProjection[];
}): {
  readonly assembly: RuntimeArtifactAssembly;
  readonly stagingDirectory: string;
  readonly files: number;
  readonly bytes: number;
} {
  const policy = parseRuntimeArtifactPolicy(input.policy),
    report = input.compilation;
  if (
    policy.appDirectory !== '.' ||
    policy.distDirectory !== '.next' ||
    report.profile !== policy.profile ||
    report.entrypoint !== 'server.ts' ||
    report.target !== 'bun' ||
    report.kind !== 'runtime-entry-compile-verification-only' ||
    report.outputs.length < 1 ||
    report.outputs.length + report.discardedCompilerFacades.length >
      MAX_RUNTIME_ENTRY_OUTPUTS ||
    input.files.length < 1 ||
    input.files.length > 100000 ||
    input.projections.length < 1 ||
    input.projections.length > 1024
  )
    throw new Error('Invalid retained runtime stage inputs');
  const selected = new Map<
      string,
      { sourcePath: string; file: RuntimeProjectionFile }
    >(),
    folded = new Set<string>(),
    generated = new Map<string, Buffer>();
  let total = 0;
  for (const value of input.files) {
    const file = fileSchema.parse(value.file);
    assertSnapshotPath(file.path);
    if (folded.has(file.path.toLowerCase()))
      throw new Error('Duplicate runtime staging file');
    folded.add(file.path.toLowerCase());
    if ((total += file.bytes) > 2 * 1024 * 1024 * 1024)
      throw new Error('Runtime staging byte limit exceeded');
    selected.set(file.path, { sourcePath: value.sourcePath, file });
  }
  function generate(p: string, bytes: Buffer) {
    assertSnapshotPath(p);
    if (folded.has(p.toLowerCase()))
      throw new Error('Generated runtime staging collision');
    folded.add(p.toLowerCase());
    if (
      bytes.length > 32 * 1024 * 1024 ||
      (total += bytes.length) > 2 * 1024 * 1024 * 1024
    )
      throw new Error('Generated runtime staging byte limit exceeded');
    generated.set(p, bytes);
  }
  const outputs = new Set<string>();
  for (const raw of report.outputs) {
    const file = fileSchema.parse(raw);
    assertSnapshotPath(file.path);
    if (!file.path.endsWith('.js') || outputs.has(file.path))
      throw new Error('Invalid compiled runtime output inventory');
    outputs.add(file.path);
    const candidate = selected.get(file.path)?.file;
    if (
      !candidate ||
      candidate.bytes !== file.bytes ||
      candidate.sha256 !== file.sha256
    )
      throw new Error('Compiled runtime output differs from retained receipt');
  }
  if (!outputs.has('server.js'))
    throw new Error('Retained root server.js required');
  const edges = new Map<string, string[]>();
  if (report.outputImports.length > 20000)
    throw new Error('Compiled output edge limit exceeded');
  for (const edge of report.outputImports) {
    if (
      !outputs.has(edge.from) ||
      !outputs.has(edge.to) ||
      (!edge.specifier.startsWith('./') && !edge.specifier.startsWith('../')) ||
      posix.normalize(posix.join(posix.dirname(edge.from), edge.specifier)) !==
        edge.to
    )
      throw new Error('Invalid compiled runtime output edge');
    const list = edges.get(edge.from) ?? [];
    list.push(edge.to);
    edges.set(edge.from, list);
  }
  const reachable = new Set<string>(),
    pending = ['server.js'];
  while (pending.length) {
    const p = pending.pop();
    if (!p || reachable.has(p)) continue;
    reachable.add(p);
    pending.push(...(edges.get(p) ?? []));
  }
  if (reachable.size !== outputs.size)
    throw new Error('Unreachable retained runtime output');
  const projectionPaths: string[] = [],
    directories = new Set<string>();
  for (const projection of input.projections) {
    if (
      hash(projection.traceBytes) !== projection.sha256 ||
      !projection.artifactTracePath.endsWith('.nft.json')
    )
      throw new Error('Changed projected runtime trace');
    generate(projection.artifactTracePath, Buffer.from(projection.traceBytes));
    projectionPaths.push(projection.artifactTracePath);
    for (const file of projection.files) {
      const candidate = selected.get(file.path)?.file;
      if (
        !candidate ||
        candidate.bytes !== file.bytes ||
        candidate.sha256 !== file.sha256
      )
        throw new Error(
          'Projected runtime payload missing or changed: ' + file.path
        );
    }
    for (const dir of projection.directories) {
      assertSnapshotPath(dir);
      directories.add(dir);
    }
  }
  const metadata = [...selected.keys()].filter(
    (p) => p.startsWith('node_modules/') && p.endsWith('/package.json')
  );
  generate(
    'runtime-package-metadata.nft.json',
    Buffer.from(JSON.stringify({ version: 1, files: metadata }))
  );
  for (const p of outputs)
    generate(
      p + '.nft.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          files: [
            ...(edges.get(p) ?? []).map((target) =>
              posix.relative(posix.dirname(p), target)
            ),
            ...(p === 'server.js'
              ? [...projectionPaths, 'runtime-package-metadata.nft.json']
              : []),
          ],
        })
      )
    );
  generate('start.mjs', Buffer.from(compiledRuntimeLauncher()));
  generate(
    'start.mjs.nft.json',
    Buffer.from(
      JSON.stringify({
        version: 1,
        files: [
          'server.js',
          'server.js.nft.json',
          '.next/required-server-files.json',
        ],
      })
    )
  );
  if (
    !policy.entrypoints.includes('start.mjs') ||
    !policy.entrypoints.includes('server.js')
  )
    throw new Error(
      'Runtime policy must declare generated launcher and server'
    );
  const target = resolve(input.stagingDirectory),
    parent = directory(dirname(target));
  assertSnapshotPath(posix.basename(target.replaceAll('\\', '/')));
  if (existsSync(target))
    throw new Error('Runtime staging directory must be absent');
  mkdirSync(target);
  directory(target);
  writeFileSync(
    join(target, marker),
    'Incomplete retained runtime inputs. Do not run or distribute.\n',
    { flag: 'wx' }
  );
  function ensure(p: string) {
    directory(parent);
    directory(target);
    let folder = target;
    for (const segment of p.split('/')) {
      folder = join(folder, segment);
      if (!existsSync(folder)) mkdirSync(folder);
      directory(folder);
    }
  }
  function write(p: string, bytes: Buffer) {
    ensure(posix.dirname(p) === '.' ? '' : posix.dirname(p));
    writeFileSync(join(target, p), bytes, { flag: 'wx' });
  }
  try {
    for (const dir of directories) ensure(dir);
    for (const { sourcePath, file } of selected.values())
      write(file.path, regular(sourcePath, file));
    for (const [p, bytes] of generated) write(p, bytes);
    checkServerDependencies(
      target,
      report,
      [...selected.values()].map((item) => item.file),
      input.projections
    );
    const assembly = captureRuntimeArtifactAssembly({
      sourceDirectory: target,
      policy,
      files: [...selected.keys(), ...generated.keys()],
    });
    unlinkSync(join(target, marker));
    return {
      assembly,
      stagingDirectory: target,
      files: selected.size + generated.size,
      bytes: total,
    };
  } catch (error) {
    directory(target);
    if (!existsSync(join(target, marker)))
      writeFileSync(
        join(target, marker),
        'Incomplete retained runtime inputs. Do not run or distribute.\n',
        { flag: 'wx' }
      );
    throw error;
  }
}
