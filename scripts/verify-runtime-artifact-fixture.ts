/** Explicit synthetic compiler smoke; no application server, database or deployment. */
import { sourceVerificationEnvironment } from './indigo/module-profile';
import { REGISTRY } from './indigo/registry';
import {
  type RuntimeArtifactPolicy,
  inspectRuntimeArtifact,
  verifyRuntimeArtifactManifest,
} from './indigo/runtime-artifact';
import {
  captureRuntimeArtifactAssembly,
  materializeRuntimeArtifactAssembly,
  runtimeArtifactAssemblyManifest,
} from './indigo/runtime-artifact-assembly';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

function fixtureVerification() {
  const root = realpathSync(process.cwd()),
    safeEnv = sourceVerificationEnvironment(process.env);
  const nextBin = join(root, 'node_modules/next/dist/bin/next');
  if (!existsSync(nextBin))
    throw new Error('Existing local Next dependency required');
  const revision = spawnSync(
    'git',
    ['-c', 'safe.directory=' + root.replaceAll('\\', '/'), 'rev-parse', 'HEAD'],
    { cwd: root, env: safeEnv, encoding: 'utf8', windowsHide: true }
  );
  const sourceRevision = revision.stdout?.trim();
  if (
    revision.status !== 0 ||
    !sourceRevision ||
    !/^[a-f0-9]{40,64}$/.test(sourceRevision)
  )
    throw new Error(
      'A readable source revision is required; no Git state is changed'
    );
  const parent = join(root, '.indigo');
  if (!existsSync(parent)) mkdirSync(parent);
  if (
    lstatSync(parent).isSymbolicLink() ||
    realpathSync(parent) !== join(root, '.indigo')
  )
    throw new Error('Unsafe compiler fixture parent');
  const fixture = mkdtempSync(join(parent, 'runtime-artifact-fixture-'));
  const checkedFixture = () => {
    const actual = realpathSync(fixture);
    if (
      dirname(actual) !== realpathSync(parent) ||
      !basename(actual).startsWith('runtime-artifact-fixture-') ||
      lstatSync(fixture).isSymbolicLink()
    )
      throw new Error('Unexpected compiler fixture cleanup target');
    return actual;
  };
  let mayClean = true;
  try {
    const version = (name: string): string => {
      const raw: unknown = JSON.parse(
        readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')
      );
      if (
        !raw ||
        typeof raw !== 'object' ||
        !('version' in raw) ||
        typeof raw.version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(raw.version)
      )
        throw new Error('Invalid installed dependency version');
      return raw.version;
    };
    const nextVersion = version('next');
    const inputs: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'indigo-runtime-artifact-fixture',
        private: true,
        dependencies: {
          next: nextVersion,
          react: version('react'),
          'react-dom': version('react-dom'),
        },
      }),
      'next.config.mjs':
        'export default ' +
        JSON.stringify({
          output: 'standalone',
          outputFileTracingRoot: root,
          productionBrowserSourceMaps: false,
          experimental: { cpus: 1 },
        }) +
        ';',
      'app/layout.jsx':
        'export default function Layout({children}){return <html lang="en"><body>{children}</body></html>}',
      'app/page.jsx':
        'import Widget from "./Widget";export default function Page(){return <Widget/>}',
      'app/Widget.jsx':
        '"use client";import {useState} from "react";export default function Widget(){const [n,setN]=useState(0);return <button onClick={()=>setN(n+1)}>Artifact fixture {n}</button>}',
    };
    for (const [p, body] of Object.entries(inputs)) {
      const target = join(fixture, p);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
    const sourceFiles = Object.entries(inputs)
      .map(([p, body]) => ({
        path: p,
        sha256: createHash('sha256').update(body).digest('hex'),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const build = spawnSync('node', [nextBin, 'build', fixture, '--webpack'], {
      cwd: fixture,
      env: { ...safeEnv, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 180000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (build.error || build.status !== 0) {
      // A timed-out compiler can still have child writers. Retain only this owned fixture for reconciliation.
      mayClean = false;
      throw new Error(
        'Synthetic Next build failed; owned fixture retained: ' +
          fixture +
          '\n' +
          (build.error?.message ?? '') +
          '\n' +
          (build.stdout ?? '').slice(-2000) +
          (build.stderr ?? '').slice(-2000)
      );
    }
    const dist = join(fixture, '.next'),
      artifact = join(dist, 'standalone'),
      appDirectory = relative(root, fixture).replaceAll('\\', '/'),
      appDist = join(artifact, appDirectory, '.next');
    const copy = (from: string, to: string) => {
      const s = lstatSync(from);
      if (!s.isFile() || s.isSymbolicLink())
        throw new Error('Synthetic packaging requires regular files');
      mkdirSync(dirname(to), { recursive: true });
      if (existsSync(to)) {
        if (
          !lstatSync(to).isFile() ||
          lstatSync(to).isSymbolicLink() ||
          !readFileSync(from).equals(readFileSync(to))
        )
          throw new Error('Conflicting synthetic artifact file');
      } else copyFileSync(from, to, constants.COPYFILE_EXCL);
    };
    const packageMetadata = (
      folder: string,
      prefix: string,
      staticFiles: boolean
    ) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (
          !staticFiles &&
          ['standalone', 'cache', 'static'].includes(entry.name)
        )
          continue;
        if (entry.isSymbolicLink())
          throw new Error('Build metadata symlink refused');
        const p = prefix ? prefix + '/' + entry.name : entry.name,
          from = join(folder, entry.name);
        if (entry.isDirectory()) packageMetadata(from, p, staticFiles);
        else if (
          entry.isFile() &&
          (staticFiles ||
            (p.endsWith('.nft.json') &&
              (p === 'next-server.js.nft.json' ||
                existsSync(join(appDist, p.slice(0, -'.nft.json'.length))))))
        )
          copy(from, join(appDist, p));
      }
    };
    packageMetadata(join(dist, 'static'), 'static', true);
    packageMetadata(dist, '', false);
    for (const [p, body] of Object.entries(inputs))
      assert.equal(
        readFileSync(join(fixture, p), 'utf8'),
        body,
        'Compiler input changed'
      );
    const policy: RuntimeArtifactPolicy = {
      formatVersion: 1,
      profile: 'native-fixture',
      sourceRevision,
      sourceManifestSha256: createHash('sha256')
        .update(JSON.stringify(sourceFiles))
        .digest('hex'),
      modules: REGISTRY.filter((x) => x.free === true).map((x) => x.id),
      omittedModules: REGISTRY.filter((x) => x.free !== true).map((x) => x.id),
      omittedProjectFiles: ['src/app/chat/[conversationId]/page.tsx'],
      forbiddenPackages: [],
      appDirectory,
      distDirectory: '.next',
      entrypoints: ['server.js'],
    };
    const manifest = inspectRuntimeArtifact(artifact, policy),
      checkedRoot = realpathSync(artifact);
    const inside = (p: string) => {
      const target = resolve(checkedRoot, p);
      if (
        !target.startsWith(checkedRoot + sep) ||
        !target.startsWith(checkedFixture() + sep)
      )
        throw new Error('Synthetic mutation escapes fixture');
      return target;
    };
    const chunk = manifest.files.find(
      (x) => x.path.includes('/.next/static/chunks/') && x.path.endsWith('.js')
    );
    if (!chunk) throw new Error('Compiler browser chunk missing');
    const target = inside(chunk.path),
      original = readFileSync(target);
    try {
      writeFileSync(
        target,
        Buffer.concat([
          original,
          Buffer.from('\n// src/core-chat/private.ts\n'),
        ])
      );
      assert.throws(
        () => inspectRuntimeArtifact(artifact, policy),
        /Omitted module/
      );
    } finally {
      writeFileSync(target, original);
    }
    const dependency = inside('node_modules/next/package.json'),
      hold = dependency + '.artifact-audit-hold';
    if (existsSync(hold)) throw new Error('Synthetic hold path already exists');
    assert.equal(dirname(realpathSync(dependency)), dirname(hold));
    try {
      renameSync(dependency, hold);
      assert.throws(
        () => inspectRuntimeArtifact(artifact, policy),
        /Required artifact file missing/
      );
    } finally {
      if (existsSync(hold)) renameSync(hold, dependency);
    }
    assert.equal(
      verifyRuntimeArtifactManifest(artifact, policy, manifest).digest,
      manifest.digest
    );
    const unselected = join(
      artifact,
      'node_modules/next/unselected-assembly-fixture.js'
    );
    writeFileSync(
      unselected,
      'throw new Error("Untraced fixture must never ship");',
      { flag: 'wx' }
    );
    const plan = captureRuntimeArtifactAssembly({
      sourceDirectory: artifact,
      policy,
      files: manifest.files
        .filter((file) => !file.path.includes('node_modules/'))
        .map((file) => file.path),
    });
    const assemblyInputs = runtimeArtifactAssemblyManifest(plan);
    const assembled = join(dist, 'assembled-runtime');
    const assembledManifest = materializeRuntimeArtifactAssembly(
      plan,
      assembled
    );
    assert.deepEqual(assembledManifest, manifest);
    assert.equal(
      existsSync(
        join(assembled, 'node_modules/next/unselected-assembly-fixture.js')
      ),
      false
    );
    const sourceHold = join(dist, 'standalone-assembly-hold');
    if (
      existsSync(sourceHold) ||
      realpathSync(dist) !== join(checkedFixture(), '.next') ||
      dirname(realpathSync(artifact)) !== realpathSync(dist) ||
      lstatSync(artifact).isSymbolicLink()
    )
      throw new Error('Unsafe compiler fixture source hold');
    renameSync(artifact, sourceHold);
    assert.equal(existsSync(artifact), false);
    assert.deepEqual(
      verifyRuntimeArtifactManifest(assembled, policy, manifest),
      manifest
    );
    return {
      nextVersion,
      sourceRevision,
      workingTree: true,
      syntheticAppOnly: true,
      productionCompiler: true,
      existingDependenciesOnly: true,
      runtimeStarted: false,
      files: manifest.files.length,
      bytes: manifest.files.reduce((n, x) => n + x.bytes, 0),
      manifestDigest: manifest.digest,
      publicChunkOmittedModuleMarkerRefused: true,
      missingRuntimeDependencyRefused: true,
      exactManifestMatchesAfterRestoration: true,
      traceAssemblyInputDigest: assemblyInputs.digest,
      traceAssemblyExactManifest: true,
      untracedDependencyExcluded: true,
      originalRuntimeTreeUnavailable: true,
      independentStaticArtifactVerified: true,
      fullProductBuildVerified: false,
      providerPlatformOrPartnerRuntimeVerified: false,
      fixtureRemoved: true,
    };
  } finally {
    if (mayClean) {
      const target = checkedFixture();
      rmSync(target, { recursive: true, force: false });
    }
  }
}
try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help')
    console.log(
      'Usage: bun scripts/verify-runtime-artifact-fixture.ts --run (synthetic build only, existing dependencies)'
    );
  else if (args.length === 1 && args[0] === '--run')
    console.log(JSON.stringify(fixtureVerification()));
  else throw new Error('Explicit --run required; use --help');
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message.slice(0, 8192)
      : 'Synthetic artifact verification failed'
  );
  process.exitCode = 1;
}
