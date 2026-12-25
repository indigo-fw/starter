import { prepareModuleDatabaseMigrations } from '../../src/core/lib/module/database-plan';
import {
  type DependencySelectionManifest,
  type InstalledDependencySelection,
  materializeInstalledDependencySelection,
  verifyMaterializedDependencySelection,
} from './installed-dependency-snapshot';
import { expectedOrmHistory } from './migration-history';
import { migrationOperatorLauncher } from './migration-operator-launcher';
import { parseGeneratedModuleDatabaseDefinitions } from './module-database';
import type { ResolvedSourceProfile } from './module-profile';
import type { RuntimeEntryReport } from './runtime-entry';
import { MAX_RUNTIME_ENTRY_OUTPUTS } from './runtime-entry-limits';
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
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { z } from 'zod';

const sha = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex');
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  local = z.string().min(1).max(2048),
  file = z
    .object({
      path: local,
      bytes: z
        .number()
        .int()
        .nonnegative()
        .max(128 * 1024 * 1024),
      sha256: hash,
    })
    .strict();
const schema = z
  .object({
    formatVersion: z.literal(1),
    kind: z.literal('migration-operator-artifact'),
    profile: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    sourceRevision: z.string().regex(/^[a-f0-9]{40,64}$/),
    sourceManifestSha256: hash,
    compilationSourceSha256: hash,
    dependencySnapshotDigest: hash,
    dependencySelectionDigest: hash,
    target: z
      .object({
        platform: z.string().min(1).max(32),
        arch: z.string().min(1).max(32),
      })
      .strict(),
    entrypoint: local,
    files: z.array(file).min(1).max(100000),
    traceDirectories: z.array(local).max(10000),
    digest: hash,
  })
  .strict();
export type MigrationOperatorManifest = z.infer<typeof schema>;
const marker = '.runtime-operator-incomplete';
function safe(p: string) {
  assertSnapshotPath(p);
  if (
    p
      .split('/')
      .some(
        (part) =>
          part.startsWith('.env') ||
          [
            '.aws',
            '.ssh',
            '.agents',
            '.claude',
            '.codex',
            '.private-storage',
            'private-storage',
            'uploads',
            marker,
          ].includes(part)
      )
  )
    throw new Error('Private migration operator path refused');
}
function canonical(p: string) {
  const absolute = resolve(p),
    s = lstatSync(absolute);
  if (
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    realpathSync(absolute) !== absolute
  )
    throw new Error('Migration operator directories must be canonical');
  return absolute;
}
function inside(root: string, p: string) {
  const local = relative(root, p);
  return (
    local === '' ||
    (!isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep))
  );
}
function read(root: string, expected: RuntimeProjectionFile) {
  safe(expected.path);
  let p = canonical(root);
  for (const part of expected.path.split('/').slice(0, -1))
    p = canonical(join(p, part));
  const target = join(root, expected.path),
    s = lstatSync(target);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    realpathSync(target) !== target ||
    s.size !== expected.bytes
  )
    throw new Error('Invalid migration operator input: ' + expected.path);
  const stamp = (s: Stats) =>
    [s.dev, s.ino, s.size, s.mode, s.mtimeMs, s.ctimeMs].join(':');
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (stamp(fstatSync(fd)) !== stamp(s))
      throw new Error('Migration operator source changed');
    const bytes = readFileSync(fd);
    if (
      bytes.length !== expected.bytes ||
      sha(bytes) !== expected.sha256 ||
      stamp(fstatSync(fd)) !== stamp(s) ||
      stamp(lstatSync(target)) !== stamp(s) ||
      realpathSync(target) !== target
    )
      throw new Error(
        'Migration operator input hash or identity changed: ' + expected.path
      );
    return bytes;
  } finally {
    closeSync(fd);
  }
}
// Only the generated data captured by the compiler can identify the selected module SQL.
// Read it as data during assembly. Never ship or import the generated TypeScript file.
function readModuleDefinitions(
  root: string,
  report: RuntimeEntryReport,
  profile: ResolvedSourceProfile
) {
  const sources = report.inputs.filter(
    (f) => f.path === 'src/generated/module-database.ts'
  );
  const source = sources[0];
  if (
    sources.length !== 1 ||
    !source ||
    source.bytes > 2 * 1024 * 1024 ||
    source.compilerSha256 !== source.sha256 ||
    source.compilerBytes !== source.bytes
  )
    throw new Error(
      'Expected one unmodified compiled module database definition'
    );
  const definitions = parseGeneratedModuleDatabaseDefinitions(
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      read(root, source)
    )
  );
  const selected = new Set(['core', ...profile.modules]);
  if (
    definitions.length !== selected.size ||
    selected.size !== profile.modules.length + 1 ||
    definitions.some((entry) => !selected.delete(entry.id)) ||
    selected.size
  )
    throw new Error('Migration module selection differs from compilation');
  return definitions;
}

/** Select from a full source inventory. A module may ship alternative migration sequences. */
export function selectMigrationOperatorAssets(input: {
  assetsDirectory: string;
  compilation: RuntimeEntryReport;
  profile: ResolvedSourceProfile;
  files: readonly RuntimeProjectionFile[];
}) {
  const { assetsDirectory: root, compilation: report, profile, files } = input;
  if (files.length > 100000)
    throw new Error('Migration source inventory limit exceeded');
  const definitions = readModuleDefinitions(root, report, profile);
  const candidates = new Map<string, RuntimeProjectionFile>();
  const assets: RuntimeProjectionFile[] = [];
  const journal = 'drizzle/meta/_journal.json';
  for (const item of files) {
    if (item.path === journal || /^drizzle\/[^/]+\.sql$/.test(item.path))
      assets.push(file.parse(item));
    else if (
      /^src\/core(?:-[a-z0-9]+)*\/database\/[^/]+\.sql$/.test(item.path)
    ) {
      if (candidates.has(item.path)) throw new Error('Duplicate module SQL');
      candidates.set(item.path, file.parse(item));
    }
  }
  const journals = assets.filter((f) => f.path === journal);
  if (journals.length !== 1 || !journals[0])
    throw new Error('Migration journal required');
  expectedOrmHistory(read(root, journals[0]), assets);
  for (const entry of definitions) {
    for (const migration of entry.migrations) {
      const path = 'src/' + entry.id + '/database/' + migration.id + '.sql';
      const asset = candidates.get(path);
      if (
        !asset ||
        asset.bytes !== migration.bytes ||
        asset.sha256 !== migration.sha256
      )
        throw new Error('Selected module SQL missing or changed: ' + path);
      assets.push(asset);
    }
  }
  prepareModuleDatabaseMigrations(root, definitions);
  return assets.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
}

/** Whole-tree exact verification without source/install reads or execution. */
export function verifyMigrationOperatorArtifact(
  rootDirectory: string,
  raw: unknown
): MigrationOperatorManifest {
  const manifest = schema.parse(raw),
    { digest, ...body } = manifest;
  if (sha(JSON.stringify(body)) !== digest)
    throw new Error('Migration operator manifest digest mismatch');
  const root = canonical(rootDirectory),
    expected = new Map<string, RuntimeProjectionFile>(),
    folders = new Set(['']);
  let bytes = 0;
  for (const f of manifest.files) {
    safe(f.path);
    if (expected.has(f.path.toLowerCase()))
      throw new Error('Duplicate migration operator inventory');
    expected.set(f.path.toLowerCase(), f);
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++)
      folders.add(parts.slice(0, i).join('/'));
    if ((bytes += f.bytes) > 2 * 1024 * 1024 * 1024)
      throw new Error('Migration operator byte limit exceeded');
  }
  for (const dir of manifest.traceDirectories) {
    safe(dir);
    const parts = dir.split('/');
    for (let i = 1; i <= parts.length; i++)
      folders.add(parts.slice(0, i).join('/'));
  }
  if (
    !expected.has('migrate.mjs') ||
    !expected.has(manifest.entrypoint.toLowerCase())
  )
    throw new Error('Migration operator entry is missing');
  let visited = 0,
    files = 0;
  function walk(local: string, depth: number) {
    if (++visited > 200000 || depth > 128)
      throw new Error('Migration operator inventory limit exceeded');
    const p = local ? join(root, local) : root,
      s = lstatSync(p);
    if (s.isSymbolicLink() || realpathSync(p) !== p)
      throw new Error('Redirected migration operator artifact');
    if (s.isDirectory()) {
      if (!folders.has(local))
        throw new Error('Unexpected migration operator directory');
      for (const name of readdirSync(p).sort())
        walk(local ? local + '/' + name : name, depth + 1);
      return;
    }
    const f = expected.get(local.toLowerCase());
    if (!f || f.path !== local)
      throw new Error('Unexpected migration operator file');
    read(root, f);
    files++;
  }
  walk('', 0);
  if (files !== expected.size)
    throw new Error('Migration operator files missing');
  for (const dir of manifest.traceDirectories) canonical(join(root, dir));
  const journal = expected.get('drizzle/meta/_journal.json');
  if (
    !journal ||
    !expected.has('package.json') ||
    !expected.has('operator.nft.json')
  )
    throw new Error('Migration metadata missing');
  expectedOrmHistory(read(root, journal), manifest.files);
  const launcher = migrationOperatorLauncher({
    entrypoint: manifest.entrypoint,
    files: manifest.files.filter((f) => f.path !== 'migrate.mjs'),
    directories: manifest.traceDirectories,
    target: manifest.target,
  });
  if (sha(launcher) !== expected.get('migrate.mjs')?.sha256)
    throw new Error('Migration launcher differs from verified inventory');
  return manifest;
}
/** Copy a separately verified migration compilation, captured SQL and exact dependency trace selection. Never runs SQL. */
export function materializeMigrationOperatorArtifact(input: {
  targetDirectory: string;
  profile: ResolvedSourceProfile;
  sourceRevision: string;
  sourceManifestSha256: string;
  compilation: RuntimeEntryReport;
  compiledDirectory: string;
  assetsDirectory: string;
  assets: readonly RuntimeProjectionFile[];
  projectManifest: { directory: string; file: RuntimeProjectionFile };
  dependencySelection: {
    proof: InstalledDependencySelection;
    manifest: DependencySelectionManifest;
  };
  trace: RuntimeTraceProjection;
}): MigrationOperatorManifest {
  if (!isAbsolute(input.targetDirectory))
    throw new Error('Absolute migration operator output required');
  const report = input.compilation;
  if (
    report.entrypoint !== 'src/scripts/migrate.ts' ||
    report.kind !== 'runtime-entry-compile-verification-only' ||
    report.target !== 'bun' ||
    report.profile !== input.profile.name ||
    !report.splitChunks ||
    report.outputs.length < 1 ||
    report.outputs.length + report.discardedCompilerFacades.length >
      MAX_RUNTIME_ENTRY_OUTPUTS ||
    input.assets.length < 1 ||
    input.assets.length > 10000
  )
    throw new Error('Invalid verified migration compilation');
  hash.parse(input.sourceManifestSha256);
  hash.parse(report.sourceSha256);
  if (!/^[a-f0-9]{40,64}$/.test(input.sourceRevision))
    throw new Error('Invalid migration source revision');
  for (const source of report.inputs) {
    safe(source.path);
    if (
      input.profile.omittedModules.some((id) =>
        source.path.startsWith('src/' + id + '/')
      ) ||
      input.profile.omittedProjectFiles.some(
        (p) => source.path === p || source.path.startsWith(p + '/')
      )
    )
      throw new Error('Omitted implementation reached migration operator');
  }
  const code = report.outputs.map((f) => file.parse(f)),
    entrypoint = code.find(
      (f) => f.path === 'src/scripts/migrate.js' || f.path === 'migrate.js'
    )?.path;
  if (!entrypoint) throw new Error('Compiled migration entry missing');
  const codePaths = new Set(code.map((f) => f.path)),
    reachable = new Set<string>(),
    pending = [entrypoint];
  if (report.outputImports.length > 20000)
    throw new Error('Migration output edge limit exceeded');
  for (const edge of report.outputImports)
    if (
      !codePaths.has(edge.from) ||
      !codePaths.has(edge.to) ||
      !edge.specifier.startsWith('.') ||
      posix.normalize(posix.join(posix.dirname(edge.from), edge.specifier)) !==
        edge.to
    )
      throw new Error('Invalid migration output edge');
  while (pending.length) {
    const current = pending.pop();
    if (!current || reachable.has(current)) continue;
    reachable.add(current);
    pending.push(
      ...report.outputImports.filter((e) => e.from === current).map((e) => e.to)
    );
  }
  if (reachable.size !== codePaths.size)
    throw new Error('Unreachable migration compiler output');
  const roots = [
      canonical(input.compiledDirectory),
      canonical(input.assetsDirectory),
      canonical(input.projectManifest.directory),
    ],
    target = resolve(input.targetDirectory),
    parent = canonical(dirname(target));
  safe(posix.basename(target.replaceAll('\\', '/')));
  if (roots.some((root) => inside(root, target) || inside(target, root)))
    throw new Error('Migration operator output overlaps source');
  if (existsSync(target))
    throw new Error('Migration operator output must be absent');
  const inventory = new Map<string, RuntimeProjectionFile>(),
    sources = new Map<string, string>();
  let total = 0;
  function select(raw: RuntimeProjectionFile, root: string) {
    const f = file.parse(raw);
    safe(f.path);
    if (inventory.has(f.path.toLowerCase()))
      throw new Error('Duplicate migration operator payload');
    if ((total += f.bytes) > 2 * 1024 * 1024 * 1024)
      throw new Error('Migration operator byte limit exceeded');
    inventory.set(f.path.toLowerCase(), f);
    sources.set(f.path, root);
  }
  for (const f of code) select(f, roots[0] ?? '');
  for (const raw of input.assets) {
    const f = file.parse(raw);
    if (
      f.path !== 'drizzle/meta/_journal.json' &&
      !/^drizzle\/[0-9]{4}_[A-Za-z0-9][A-Za-z0-9_-]*\.sql$/.test(f.path) &&
      !/^src\/core(?:-[a-z0-9]+)*\/database\/[0-9]{4}_[a-z][a-z0-9_]*\.sql$/.test(
        f.path
      )
    )
      throw new Error('Unexpected migration data path');
    if (f.path.startsWith('src/')) {
      const id = f.path.split('/')[1];
      if (id !== 'core' && !input.profile.modules.includes(id ?? ''))
        throw new Error('Unselected module SQL refused');
    }
    select(f, roots[1] ?? '');
  }
  const approved = selectMigrationOperatorAssets({
    assetsDirectory: input.assetsDirectory,
    compilation: report,
    profile: input.profile,
    files: input.assets,
  });
  if (approved.length !== input.assets.length)
    throw new Error('Undeclared module SQL');
  if (input.projectManifest.file.path !== 'package.json')
    throw new Error('Captured project package metadata required');
  select(input.projectManifest.file, roots[2] ?? '');
  const expectedRequests = [
    ...new Set(
      input.trace.files
        .filter((f) => f.path.startsWith('node_modules/'))
        .map((f) => f.path.slice('node_modules/'.length))
    ),
  ].sort();
  if (
    JSON.stringify(expectedRequests) !==
    JSON.stringify(input.dependencySelection.manifest.requestedPaths)
  )
    throw new Error(
      'Migration dependency selection differs from genuine trace'
    );
  for (const f of input.dependencySelection.manifest.files) {
    select({ ...f, path: 'node_modules/' + f.path }, '');
  }
  if (
    input.trace.artifactTracePath !== 'operator.nft.json' ||
    input.trace.traceBytes.byteLength > 32 * 1024 * 1024 ||
    sha(input.trace.traceBytes) !== input.trace.sha256
  )
    throw new Error('Changed migration operator trace');
  for (const f of input.trace.files) {
    const selected = inventory.get(f.path.toLowerCase());
    if (
      !selected ||
      selected.path !== f.path ||
      selected.bytes !== f.bytes ||
      selected.sha256 !== f.sha256
    )
      throw new Error('Migration trace payload missing or changed');
  }
  const directories = [...input.trace.directories].sort();
  for (const dir of directories) safe(dir);
  const trace = Buffer.from(input.trace.traceBytes);
  select(
    { path: 'operator.nft.json', bytes: trace.length, sha256: sha(trace) },
    ''
  );
  const launcher = Buffer.from(
    migrationOperatorLauncher({
      entrypoint,
      files: [...inventory.values()],
      directories,
      target: { platform: process.platform, arch: process.arch },
    })
  );
  select(
    { path: 'migrate.mjs', bytes: launcher.length, sha256: sha(launcher) },
    ''
  );
  mkdirSync(target);
  writeFileSync(
    join(target, marker),
    'Incomplete migration operator. Do not run or distribute.\n',
    { flag: 'wx' }
  );
  function ensure(p: string) {
    canonical(parent);
    canonical(target);
    let current = target;
    for (const part of p.split('/').filter(Boolean)) {
      current = join(current, part);
      if (!existsSync(current)) mkdirSync(current);
      canonical(current);
    }
  }
  function write(p: string, b: Buffer) {
    ensure(posix.dirname(p) === '.' ? '' : posix.dirname(p));
    writeFileSync(join(target, p), b, { flag: 'wx' });
  }
  try {
    for (const f of inventory.values()) {
      const root = sources.get(f.path);
      if (root) write(f.path, read(root, f));
    }
    const copied = materializeInstalledDependencySelection(
      input.dependencySelection.proof,
      join(target, 'node_modules')
    );
    if (
      JSON.stringify(copied) !==
      JSON.stringify(input.dependencySelection.manifest)
    )
      throw new Error('Dependency selection receipt changed');
    verifyMaterializedDependencySelection(
      input.dependencySelection.proof,
      join(target, 'node_modules')
    );
    for (const dir of directories) ensure(dir);
    write('migrate.mjs', launcher);
    write('operator.nft.json', trace);
    const body = {
      formatVersion: 1 as const,
      kind: 'migration-operator-artifact' as const,
      profile: input.profile.name,
      sourceRevision: input.sourceRevision,
      sourceManifestSha256: input.sourceManifestSha256,
      compilationSourceSha256: report.sourceSha256,
      dependencySnapshotDigest: copied.snapshotDigest,
      dependencySelectionDigest: copied.digest,
      target: { platform: process.platform, arch: process.arch },
      entrypoint,
      files: [...inventory.values()].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0
      ),
      traceDirectories: directories,
    };
    const manifest = { ...body, digest: sha(JSON.stringify(body)) };
    unlinkSync(join(target, marker));
    return verifyMigrationOperatorArtifact(target, manifest);
  } catch (error) {
    try {
      canonical(target);
      if (!existsSync(join(target, marker)))
        writeFileSync(
          join(target, marker),
          'Incomplete migration operator. Do not run or distribute.\n',
          { flag: 'wx' }
        );
    } catch {
      /* Preserve the original copy failure. */
    }
    throw error;
  }
}
