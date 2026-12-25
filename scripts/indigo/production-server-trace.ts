import { compiledRuntimeLauncher } from './compiled-runtime-launcher';
import {
  captureInstalledDependencySelection,
  captureInstalledDependencySnapshot,
} from './installed-dependency-snapshot';
import { sourceVerificationEnvironment } from './module-profile';
import type { RuntimeEntryReport } from './runtime-entry';
import { resolveRuntimeImportSites } from './runtime-import-resolution';
import { assertSnapshotPath } from './source-snapshot';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';

const entry = 'next/dist/server/next.js';
const tracer = 'next/dist/compiled/@vercel/nft/index.js';
// Only this bootstrap has been checked for the production-only edges below.
// Any change requires review before the dev branches can be omitted again.
const reviewed = new Map([
  [entry, '8d79ba6b187417427456887f4beecdb48ef3eeaf733d82333207a7d3a195d9a4'],
  [
    'next/dist/server/config.js',
    'f3c946d71162b7812eac1be85226871993754763f87e247c14b8890528b0b41c',
  ],
  [
    'next/dist/server/lib/router-server.js',
    'd692be4280114f0bede996c8e8f4244ff9765684b38e6b1c8677d0999d487b82',
  ],
  [
    'next/package.json',
    'a841d9a34162b95ec13f6401baffaf62eaa0d6c1cd852a97b86e6446af4d663f',
  ],
  [tracer, '19e4e6ea76d56deed0da625b0d9cbe5f5a761cf87a1c502bbb09c9406a70527e'],
]);
const serverHash =
  '550778ba00478e8f0f644784e5ba44207b3fd3f07bd34d97731feef5cedc0b83';
const launcherHash =
  'ddc2e2e85acddd7c3b15db29addbc259a09d9bbe30906feb4ca9e5f1f96278e4';
const hash = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const prefix = 'node_modules/';
const output = z
  .object({
    files: z.array(z.string().min(1).max(4096)).min(1).max(100000),
    warnings: z.literal(0),
  })
  .strict();

export function checkProductionTraceResult(
  raw: unknown,
  expected: readonly string[],
  allowProject: boolean
) {
  const { files } = output.parse(raw);
  const seen = new Set<string>();
  for (const file of files) {
    assertSnapshotPath(file);
    if (
      seen.has(file) ||
      (!file.startsWith(prefix) && !(allowProject && file === 'package.json'))
    )
      throw Error('Unexpected production trace path');
    seen.add(file);
  }
  if (expected.some((file) => !seen.has(file)))
    throw Error('Production trace lost an entrypoint');
  return files;
}

export function assertProductionBootstrap(
  report: Pick<
    RuntimeEntryReport,
    'inputs' | 'entrypoint' | 'externalImportSites'
  >
) {
  const inputs = report.inputs.filter((f) => f.path === 'server.ts');
  const imports = report.externalImportSites.filter(
    (s) => s.specifier === 'next'
  );
  if (
    report.entrypoint !== 'server.ts' ||
    inputs.length !== 1 ||
    inputs[0]?.sha256 !== serverHash ||
    inputs[0]?.compilerSha256 !== serverHash ||
    inputs[0]?.bytes !== 17741 ||
    inputs[0]?.compilerBytes !== 17741 ||
    imports.length !== 1 ||
    imports[0]?.from !== 'server.js' ||
    imports[0]?.kind !== 'import' ||
    imports[0]?.occurrences !== 1 ||
    hash(compiledRuntimeLauncher({ platform: 'target', arch: 'arch' })) !==
      launcherHash
  )
    throw Error('Review changed production server or launcher before tracing');
}

// Keep input off the command line. The visitor is used only for the Next
// bootstrap. No exclusions apply to application package dependencies.
const runner = String.raw`
 const fs=require('node:fs'),path=require('node:path');
 const {starts,covered,bootstrap}=JSON.parse(fs.readFileSync(0,'utf8'));
 const {nodeFileTrace}=require('./node_modules/next/dist/compiled/@vercel/nft/index.js');
 const ignored=new Set(covered);
 const normal=p=>p.split(path.sep).join('/');
 if(bootstrap)for(const p of ['server/lib/router-utils/setup-dev-bundler.js','server/dev/next-dev-server.js','server/next-typescript.js','build/swc/index.js'])ignored.add('node_modules/next/dist/'+p);
 nodeFileTrace(starts,{base:process.cwd(),processCwd:process.cwd(),conditions:['bun','node','production'],
 ...(bootstrap?{ignore:p=>ignored.has(normal(p))}:{}),
 analysis:{emitGlobs:true,computeFileReferences:true,evaluatePureExpressions:true}
 }).then(r=>process.stdout.write(JSON.stringify({files:[...r.fileList].map(normal).sort(),warnings:r.warnings.size}))).catch(()=>{process.exitCode=1});
`;
function trace(root: string, starts: string[], covered?: string[]) {
  if (!starts.length) return [];
  const bytes = execFileSync('node', ['-e', runner], {
    cwd: root,
    env: {
      ...sourceVerificationEnvironment(process.env),
      NODE_ENV: 'production',
    },
    input: JSON.stringify({
      starts,
      covered: covered ?? [],
      bootstrap: covered !== undefined,
    }),
    windowsHide: true,
    timeout: 90000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return checkProductionTraceResult(
    JSON.parse(bytes.toString('utf8')) as unknown,
    starts,
    covered === undefined
  );
}

/** A local trace for an already captured production frontend. Staging and inspection remain mandatory. */
export function traceProductionServer(input: {
  project: string;
  compilation: RuntimeEntryReport;
  frontend: ReadonlySet<string>;
  packageSha256: string;
}) {
  const { project, frontend, compilation } = input;
  assertProductionBootstrap(compilation);
  const dependencies = join(project, 'node_modules');
  const snapshot = captureInstalledDependencySnapshot({
    projectRoot: project,
    mode: 'build',
  });
  if (snapshot.manifest.projectManifestSha256 !== input.packageSha256)
    throw Error('Preview and dependency manifests differ');
  const captured = new Map(snapshot.manifest.files.map((f) => [f.path, f]));
  function verifyFramework() {
    for (const [name, digest] of reviewed) {
      const file = join(dependencies, name),
        stat = lstatSync(file);
      if (
        captured.get(name)?.sha256 !== digest ||
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size !== captured.get(name)?.bytes ||
        realpathSync(file) !== file ||
        hash(readFileSync(file)) !== digest
      )
        throw Error('Review changed framework or tracer before packaging');
    }
  }
  verifyFramework();
  for (const path of frontend)
    if (!captured.has(path)) throw Error('Uncaptured frontend dependency');
  const sites = resolveRuntimeImportSites({
    manifest: snapshot.manifest,
    dependencies,
    sites: compilation.externalImportSites.map(({ kind, specifier }) => ({
      kind,
      specifier,
    })),
    covered: [...frontend].map((p) => join(dependencies, p)),
  });
  const starts = new Set<string>();
  for (const site of sites) {
    if (site.bunBuiltin) continue;
    const name = relative(dependencies, site.path).split(sep).join('/');
    if (site.specifier === 'next') {
      if (name !== entry) throw Error('Unexpected framework entrypoint');
    } else if (site.specifier === 'sharp') {
      if (
        !name.startsWith('sharp/') ||
        !site.coveredByFrontend ||
        ![...frontend].some((f) => /sharp.+\.node$/.test(f))
      )
        throw Error('Missing frontend image dependency');
    } else starts.add(prefix + name);
  }
  const files = new Set(trace(project, [...starts].sort()));
  verifyFramework();
  if (!frontend.has(entry))
    for (const p of trace(
      project,
      [prefix + entry],
      [...frontend].map((f) => prefix + f)
    ))
      files.add(p);
  verifyFramework();
  const requested = new Set(frontend);
  for (const file of files)
    if (file.startsWith(prefix)) requested.add(file.slice(prefix.length));
  const selection = captureInstalledDependencySelection(
    snapshot.proof,
    [...requested].sort()
  ).manifest;
  return {
    selection,
    traceFiles: [...files].sort(),
    snapshotFiles: snapshot.manifest.files.length,
  };
}
