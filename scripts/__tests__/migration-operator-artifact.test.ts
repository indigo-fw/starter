// @vitest-environment node
import {
  captureInstalledDependencySelection,
  captureInstalledDependencySnapshot,
} from '../indigo/installed-dependency-snapshot';
import {
  checkMigrationHistory,
  expectedOrmHistory,
} from '../indigo/migration-history';
import {
  materializeMigrationOperatorArtifact,
  selectMigrationOperatorAssets,
  verifyMigrationOperatorArtifact,
} from '../indigo/migration-operator-artifact';
import { runMigrationOperatorPackagingCli } from '../indigo/migration-operator-packaging-cli';
import { renderModuleDatabaseDefinitions } from '../indigo/module-database';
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
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [],
  links: string[] = [];
afterEach(() => {
  for (const p of links.splice(0)) unlinkSync(p);
  for (const root of roots.splice(0)) {
    if (
      dirname(realpathSync(root)) !== realpathSync(tmpdir()) ||
      !basename(root).startsWith('indigo-migration-artifact-') ||
      lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unsafe migration artifact cleanup');
    rmSync(root, { recursive: true });
  }
});
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
function put(root: string, path: string, text: string) {
  const p = join(root, path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  const b = Buffer.from(text);
  return { path, bytes: b.length, sha256: sha(b) };
}
function fixture() {
  const root = realpathSync(
    mkdtempSync(join(realpathSync(tmpdir()), 'indigo-migration-artifact-'))
  );
  roots.push(root);
  const install = join(root, 'install'),
    compiled = join(root, 'compiled'),
    assetsDir = join(root, 'assets');
  for (const p of [install, compiled, assetsDir]) mkdirSync(p);
  const meta = put(
    install,
    'package.json',
    '{"dependencies":{"alpha":"1.0.0"}}'
  );
  put(
    install,
    'node_modules/alpha/package.json',
    '{"name":"alpha","version":"1.0.0","main":"index.js"}'
  );
  put(
    install,
    'node_modules/alpha/index.js',
    'throw new Error("Never import packages during assembly");'
  );
  put(install, 'node_modules/alpha/LICENSE', 'Synthetic inert licence.');
  const snapshot = captureInstalledDependencySnapshot({
      projectRoot: install,
      mode: 'runtime',
    }),
    selection = captureInstalledDependencySelection(snapshot.proof, [
      'alpha/index.js',
    ]);
  const code = put(
      compiled,
      'src/scripts/migrate.js',
      'throw new Error("Never execute SQL during assembly");'
    ),
    assets = [
      put(
        assetsDir,
        'drizzle/meta/_journal.json',
        '{"version":"7","dialect":"postgresql","entries":[{"idx":0,"when":1,"tag":"0000_initial","version":"7","breakpoints":true}]}'
      ),
      put(
        assetsDir,
        'drizzle/0000_initial.sql',
        '-- Synthetic SQL fixture only.'
      ),
    ];
  const profile = {
    name: 'synthetic',
    modules: ['core-base'],
    omittedModules: ['core-chat'],
    omittedProjectFiles: [],
  };
  const moduleSql = put(
    assetsDir,
    'src/core-base/database/0001_test.sql',
    'SELECT 1;\n'
  );
  assets.push(moduleSql);
  const data = put(
    assetsDir,
    'src/generated/module-database.ts',
    renderModuleDatabaseDefinitions([
      { id: 'core', requires: [], migrations: [] },
      {
        id: 'core-base',
        requires: ['core'],
        migrations: [
          { id: '0001_test', sha256: moduleSql.sha256, bytes: moduleSql.bytes },
        ],
      },
    ])
  );
  const compilation: RuntimeEntryReport = {
    formatVersion: 1,
    kind: 'runtime-entry-compile-verification-only',
    profile: profile.name,
    entrypoint: 'src/scripts/migrate.ts',
    target: 'bun',
    splitChunks: true,
    sourceSha256: 'c'.repeat(64),
    inputs: [
      { ...data, compilerBytes: data.bytes, compilerSha256: data.sha256 },
    ],
    outputs: [code],
    discardedCompilerFacades: [],
    externalImports: ['alpha'],
    externalImportSites: [],
    outputImports: [],
    compilerByteAdjustments: [],
    runtimeStarted: false,
    dependencyClosureVerified: false,
    deployableArtifact: false,
  };
  const raw = Buffer.from(
      JSON.stringify({
        version: 1,
        files: [
          code.path,
          ...assets.map((f) => relative(compiled, join(assetsDir, f.path))),
          relative(compiled, join(install, 'node_modules/alpha/index.js')),
        ],
      })
    ),
    projector = createRuntimeTraceProjector({
      roots: [
        { sourceDirectory: compiled, artifactDirectory: '', files: [code] },
        { sourceDirectory: assetsDir, artifactDirectory: '', files: assets },
        {
          sourceDirectory: join(install, 'node_modules'),
          artifactDirectory: 'node_modules',
          files: snapshot.manifest.files,
        },
      ],
    }),
    trace = projector.project({
      sourceTracePath: join(compiled, 'input.nft.json'),
      artifactTracePath: 'operator.nft.json',
      traceBytes: raw,
      traceSha256: sha(raw),
    });
  return {
    root,
    install,
    compiled,
    assetsDir,
    input: {
      targetDirectory: join(root, 'artifact'),
      profile,
      sourceRevision: 'a'.repeat(40),
      sourceManifestSha256: 'b'.repeat(64),
      compilation,
      compiledDirectory: compiled,
      assetsDirectory: assetsDir,
      assets,
      projectManifest: { directory: install, file: meta },
      dependencySelection: selection,
      trace,
    },
  };
}
it('assembles a source-free operator with exact SQL/code/traced packages and verifies without the source install', () => {
  const f = fixture(),
    manifest = materializeMigrationOperatorArtifact(f.input);
  expect(manifest.entrypoint).toBe('src/scripts/migrate.js');
  expect(
    manifest.files.some((file) => file.path === 'node_modules/alpha/LICENSE')
  ).toBe(true);
  expect(existsSync(join(f.input.targetDirectory, '.next'))).toBe(false);
  renameSync(f.install, join(f.root, 'unavailable-install'));
  renameSync(f.compiled, join(f.root, 'unavailable-code'));
  renameSync(f.assetsDir, join(f.root, 'unavailable-assets'));
  expect(
    verifyMigrationOperatorArtifact(
      f.input.targetDirectory,
      JSON.parse(JSON.stringify(manifest))
    )
  ).toEqual(manifest);
});
it.each(['extra.txt', 'private-storage/blob.bin'])(
  'refuses extra artifact payload %s',
  (path) => {
    const f = fixture(),
      manifest = materializeMigrationOperatorArtifact(f.input);
    put(f.input.targetDirectory, path, 'Unexpected payload');
    expect(() =>
      verifyMigrationOperatorArtifact(f.input.targetDirectory, manifest)
    ).toThrow();
  }
);
it('refuses missing or modified payloads and a changed manifest digest', () => {
  const f = fixture(),
    manifest = materializeMigrationOperatorArtifact(f.input);
  writeFileSync(
    join(f.input.targetDirectory, 'drizzle/0000_initial.sql'),
    'Changed'
  );
  expect(() =>
    verifyMigrationOperatorArtifact(f.input.targetDirectory, manifest)
  ).toThrow();
  const g = fixture(),
    m = materializeMigrationOperatorArtifact(g.input);
  rmSync(join(g.input.targetDirectory, 'src/scripts/migrate.js'));
  expect(() =>
    verifyMigrationOperatorArtifact(g.input.targetDirectory, m)
  ).toThrow('missing');
  expect(() =>
    verifyMigrationOperatorArtifact(g.input.targetDirectory, {
      ...m,
      digest: '0'.repeat(64),
    })
  ).toThrow('digest');
});
it('refuses changed retained bytes and preserves the incomplete output marker', () => {
  const f = fixture();
  writeFileSync(join(f.assetsDir, 'drizzle/0000_initial.sql'), 'Changed');
  expect(() => materializeMigrationOperatorArtifact(f.input)).toThrow();
  expect(
    existsSync(join(f.input.targetDirectory, '.runtime-operator-incomplete'))
  ).toBe(true);
});
it('refuses app entries, omitted implementation and unselected module SQL', () => {
  const f = fixture();
  expect(() =>
    materializeMigrationOperatorArtifact({
      ...f.input,
      compilation: { ...f.input.compilation, entrypoint: 'server.ts' },
    })
  ).toThrow('Invalid verified');
  f.input.compilation.inputs.push({
    path: 'src/core-chat/index.ts',
    bytes: 1,
    sha256: 'd'.repeat(64),
    compilerBytes: 1,
    compilerSha256: 'd'.repeat(64),
  });
  expect(() => materializeMigrationOperatorArtifact(f.input)).toThrow(
    'Omitted'
  );
  const g = fixture();
  g.input.assets.push(
    put(
      g.assetsDir,
      'src/core-chat/database/0001_invariants.sql',
      '-- Not selected'
    )
  );
  expect(() => materializeMigrationOperatorArtifact(g.input)).toThrow(
    'Unselected'
  );
});
it('refuses dependency selection drift, changed traces and existing destinations before writing', () => {
  const f = fixture(),
    snapshot = captureInstalledDependencySnapshot({
      projectRoot: f.install,
      mode: 'runtime',
    }),
    different = captureInstalledDependencySelection(snapshot.proof, [
      'alpha/index.js',
      'alpha/package.json',
    ]);
  expect(() =>
    materializeMigrationOperatorArtifact({
      ...f.input,
      dependencySelection: different,
    })
  ).toThrow('genuine trace');
  const g = fixture();
  g.input.trace.traceBytes.fill(32);
  expect(() => materializeMigrationOperatorArtifact(g.input)).toThrow(
    'Changed'
  );
  const h = fixture();
  mkdirSync(h.input.targetDirectory);
  put(h.input.targetDirectory, 'preserve.txt', 'keep');
  expect(() => materializeMigrationOperatorArtifact(h.input)).toThrow('absent');
  expect(
    readFileSync(join(h.input.targetDirectory, 'preserve.txt'), 'utf8')
  ).toBe('keep');
});
it('refuses reparse points even when redirected bytes match', () => {
  const f = fixture(),
    manifest = materializeMigrationOperatorArtifact(f.input),
    p = join(f.input.targetDirectory, 'drizzle/0000_initial.sql'),
    other = join(f.root, 'copied.sql');
  writeFileSync(other, readFileSync(p));
  rmSync(p);
  symlinkSync(other, p, 'file');
  links.push(p);
  expect(() =>
    verifyMigrationOperatorArtifact(f.input.targetDirectory, manifest)
  ).toThrow('Redirected');
});

function jobFixture() {
  const f = fixture(),
    snapshot = captureInstalledDependencySnapshot({
      projectRoot: f.install,
      mode: 'build',
    }),
    raw = Buffer.from(
      JSON.stringify({
        version: 1,
        files: [
          f.input.compilation.outputs[0]?.path,
          ...f.input.assets.map((asset) =>
            relative(f.compiled, join(f.assetsDir, asset.path))
          ),
          relative(f.compiled, join(f.install, 'node_modules/alpha/index.js')),
        ],
      })
    ),
    tracePath = join(f.root, 'original.nft.json');
  writeFileSync(tracePath, raw);
  const job = {
    formatVersion: 1,
    kind: 'migration-operator-package-job',
    target: { platform: process.platform, arch: process.arch },
    profile: f.input.profile,
    sourceRevision: f.input.sourceRevision,
    sourceManifestSha256: f.input.sourceManifestSha256,
    compilation: f.input.compilation,
    compiledDirectory: f.compiled,
    assetsDirectory: f.assetsDir,
    assets: f.input.assets,
    projectManifest: f.input.projectManifest,
    dependencyInstall: {
      projectRoot: f.install,
      dependencyRoot: join(f.install, 'node_modules'),
      snapshotDigest: snapshot.manifest.digest,
    },
    trace: {
      sourceTracePath: join(f.compiled, 'input.nft.json'),
      tracePath,
      traceSha256: sha(raw),
      warnings: [] as string[],
      roots: [
        {
          sourceDirectory: f.compiled,
          artifactDirectory: '',
          files: f.input.compilation.outputs,
        },
        {
          sourceDirectory: f.assetsDir,
          artifactDirectory: '',
          files: f.input.assets,
        },
        {
          sourceDirectory: join(f.install, 'node_modules'),
          artifactDirectory: 'node_modules',
          files: snapshot.manifest.files,
        },
      ],
    },
  };
  const jobPath = join(f.root, 'job.json'),
    receiptPath = join(f.root, 'receipt.json'),
    write = () => {
      const raw = Buffer.from(JSON.stringify(job));
      writeFileSync(jobPath, raw);
      return [
        '--input',
        jobPath,
        '--input-sha256',
        sha(raw),
        '--artifact',
        f.input.targetDirectory,
        '--receipt',
        receiptPath,
      ];
    };
  return { ...f, job, jobPath, receiptPath, write };
}
it('packages a reviewed migration job with the maintained command without executing its entry or SQL', () => {
  const f = jobFixture(),
    lines: string[] = [];
  runMigrationOperatorPackagingCli(f.write(), (line) => lines.push(line));
  const receipt = JSON.parse(readFileSync(f.receiptPath, 'utf8')) as {
    sqlExecuted: boolean;
    manifest: unknown;
  };
  expect(receipt.sqlExecuted).toBe(false);
  expect(
    verifyMigrationOperatorArtifact(f.input.targetDirectory, receipt.manifest)
      .entrypoint
  ).toBe('src/scripts/migrate.js');
  expect(lines).toHaveLength(1);
});
it('refuses changed jobs, warned traces and wrong target platforms before outputs', () => {
  const f = jobFixture(),
    args = f.write();
  writeFileSync(f.jobPath, '{}');
  expect(() => runMigrationOperatorPackagingCli(args, () => {})).toThrow(
    'hash'
  );
  expect(existsSync(f.input.targetDirectory)).toBe(false);
  const g = jobFixture();
  g.job.trace.warnings.push('missing dependency');
  expect(() => runMigrationOperatorPackagingCli(g.write(), () => {})).toThrow(
    'Warned'
  );
  const h = jobFixture();
  h.job.target.arch = process.arch === 'arm64' ? 'x64' : 'arm64';
  expect(() => runMigrationOperatorPackagingCli(h.write(), () => {})).toThrow(
    'platform'
  );
});
it('refuses snapshot drift, app compiler reports, output collisions and ambiguous arguments', () => {
  const f = jobFixture();
  f.job.dependencyInstall.snapshotDigest = '0'.repeat(64);
  expect(() => runMigrationOperatorPackagingCli(f.write(), () => {})).toThrow(
    'snapshot changed'
  );
  expect(existsSync(f.input.targetDirectory)).toBe(false);
  const g = jobFixture();
  g.job.compilation.entrypoint = 'server.ts';
  expect(() => runMigrationOperatorPackagingCli(g.write(), () => {})).toThrow();
  const h = jobFixture(),
    args = h.write();
  writeFileSync(h.receiptPath, 'preserve');
  expect(() => runMigrationOperatorPackagingCli(args, () => {})).toThrow(
    'absent'
  );
  expect(readFileSync(h.receiptPath, 'utf8')).toBe('preserve');
  expect(() =>
    runMigrationOperatorPackagingCli(
      [...f.write(), '--input', 'duplicate'],
      () => {}
    )
  ).toThrow('Invalid');
});

it('refuses operator assets that omit or add a Drizzle step, even with an otherwise valid receipt', () => {
  const f = fixture();
  expect(() =>
    materializeMigrationOperatorArtifact({
      ...f.input,
      assets: f.input.assets.slice(0, 1),
    })
  ).toThrow('inventory differs');
  const extra = put(f.assetsDir, 'drizzle/0001_extra.sql', 'SELECT 1;');
  expect(() =>
    materializeMigrationOperatorArtifact({
      ...f.input,
      assets: [...f.input.assets, extra],
    })
  ).toThrow('inventory differs');
  expect(existsSync(f.input.targetDirectory)).toBe(false);
});
it('requires strictly ordered timestamps and exact SQL identities', () => {
  const f = fixture();
  for (const [idx, tag, when] of [
    [1, '0001_next', 1],
    [0, '0001_next', 2],
    [1, '0001_other', 2],
  ]) {
    const journal = Buffer.from(
      JSON.stringify({
        version: '7',
        dialect: 'postgresql',
        entries: [
          {
            idx: 0,
            tag: '0000_initial',
            when: 1,
            version: '7',
            breakpoints: true,
          },
          { idx, tag, when, version: '7', breakpoints: true },
        ],
      })
    );
    expect(() =>
      expectedOrmHistory(journal, [
        ...f.input.assets,
        { path: 'drizzle/0001_next.sql', sha256: 'c'.repeat(64) },
      ])
    ).toThrow('order or identity');
  }
});
it('compares applied history to the declared migrations before checking repeatability', () => {
  const f = fixture();
  const expected = expectedOrmHistory(
    readFileSync(join(f.assetsDir, 'drizzle/meta/_journal.json')),
    f.input.assets
  );
  const modules = [
    { id: 'core', migrations: [{ id: '0001_test', sha256: 'd'.repeat(64) }] },
  ];
  const receipt = {
    module_id: 'core',
    migration_id: '0001_test',
    sha256: 'd'.repeat(64),
  };
  const actual = { orm: expected, moduleSql: [receipt] };
  expect(() => checkMigrationHistory(expected, modules, actual)).not.toThrow();
  for (const modified of [
    { hash: 'a'.repeat(64) },
    { id: 2 },
    { created_at: '2' },
  ])
    expect(() =>
      checkMigrationHistory(expected, modules, {
        ...actual,
        orm: expected.map((r) => ({ ...r, ...modified })),
      })
    ).toThrow('Drizzle');
  for (const moduleSql of [
    [],
    [receipt, receipt],
    [{ ...receipt, sha256: 'f'.repeat(64) }],
    [{ ...receipt, module_id: 'other' }],
  ])
    expect(() =>
      checkMigrationHistory(expected, modules, { ...actual, moduleSql })
    ).toThrow('module migration');
});

it.each([
  'missing',
  'extra',
  'changed',
  'unselected',
  'source',
  'transformation',
  'unbound',
])('refuses module SQL drift before writing (%s)', (kind) => {
  const f = fixture();
  const path = 'src/core-base/database/0001_test.sql';
  const source = f.input.compilation.inputs[0];
  if (!source) throw new Error('Missing fixture');
  switch (kind) {
    case 'missing':
      f.input.assets.pop();
      break;
    case 'extra':
      f.input.assets.push(
        put(f.assetsDir, 'src/core-base/database/0002_extra.sql', 'SELECT 2;')
      );
      break;
    case 'changed':
      f.input.assets.pop();
      f.input.assets.push(put(f.assetsDir, path, 'SELECT 3;\n'));
      break;
    case 'unselected':
      f.input.profile.modules.push('core-new');
      break;
    case 'source':
      put(f.assetsDir, source.path, 'throw new Error("Never execute");');
      break;
    case 'transformation':
      source.compilerSha256 = 'f'.repeat(64);
      break;
    case 'unbound':
      f.input.compilation.inputs = [];
      break;
  }
  expect(() => materializeMigrationOperatorArtifact(f.input)).toThrow(
    /module SQL|module selection|module database definition|operator input/
  );
  expect(existsSync(f.input.targetDirectory)).toBe(false);
});
it.each(['journal', 'launcher'])(
  'checks the detached %s even with updated file and receipt hashes',
  (kind) => {
    const f = fixture(),
      root = f.input.targetDirectory;
    const manifest = materializeMigrationOperatorArtifact(f.input);
    expect(manifest.files.some((entry) => entry.path.endsWith('.ts'))).toBe(
      false
    );
    const changed =
      kind === 'journal'
        ? put(
            root,
            'drizzle/meta/_journal.json',
            readFileSync(
              join(root, 'drizzle/meta/_journal.json'),
              'utf8'
            ).replace('0000_initial', '0000_changed')
          )
        : put(root, 'migrate.mjs', 'throw new Error("unexpected launcher")');
    const { digest, ...body } = manifest;
    body.files = body.files.map((entry) =>
      entry.path === changed.path ? changed : entry
    );
    const updated = sha(Buffer.from(JSON.stringify(body)));
    expect(updated).not.toBe(digest);
    expect(() =>
      verifyMigrationOperatorArtifact(root, { ...body, digest: updated })
    ).toThrow(kind === 'journal' ? 'journal' : 'launcher');
  }
);

it('selects only the active module sequence from a source containing alternate names for identical SQL', () => {
  const f = fixture();
  const alternate = put(
    f.assetsDir,
    'src/core-base/database/0003_test.sql',
    'SELECT 1;\n'
  );
  const files = [...f.input.assets, alternate, f.input.projectManifest.file];
  const assets = selectMigrationOperatorAssets({ ...f.input, files });
  expect(assets.map((f) => f.path)).toEqual(
    f.input.assets.map((f) => f.path).sort()
  );
  expect(() =>
    selectMigrationOperatorAssets({
      ...f.input,
      files: files.filter((f) => !f.path.endsWith('/0001_test.sql')),
    })
  ).toThrow('missing or changed');
  expect(() =>
    selectMigrationOperatorAssets({ ...f.input, files: [...files, alternate] })
  ).toThrow('Duplicate');
  const result = materializeMigrationOperatorArtifact({ ...f.input, assets });
  expect(result.files.map((f) => f.path)).not.toContain(alternate.path);
});
