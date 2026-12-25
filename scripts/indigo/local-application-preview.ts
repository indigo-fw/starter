import { createPostgresClient } from '../../src/core/lib/infra/postgres';
import { compiledRuntimeLauncher } from './compiled-runtime-launcher';
import {
  applyCompiledRuntimeTracePolicy,
  isRootDocumentationReceipt,
} from './compiled-runtime-tracing';
import {
  assembleDetachedPreview,
  assertDetachedPreviewParent,
} from './detached-preview';
import { localPreviewArtifacts } from './local-preview-artifacts';
import {
  assertPreviewDependencySource,
  captureLocalPreviewDependencies,
} from './local-preview-dependencies';
import { localPreviewFeatureFlags } from './local-preview-feature-flags';
import {
  type LocalPreviewPaymentFixture,
  prepareLocalPreviewPayment,
} from './local-preview-payment';
import {
  releaseLocalPreviewPorts,
  reserveLocalPreviewPorts,
} from './local-preview-ports';
import {
  assertPreviewRuntimeProfile,
  selectLocalPreviewProfile,
} from './local-preview-profile';
import { localPreviewMigrationEntryOption } from './local-preview-runtime-entry';
import {
  type LocalPreviewRuntimeEntryOptions,
  localPreviewRuntimeEntryOption,
  retainLocalPreviewRuntimeEntry,
  stagePreviewEntry,
} from './local-preview-runtime-entry';
import { readPreviewStartupDiagnostic } from './local-preview-startup-diagnostic';
import { checkMigrationHistory, expectedOrmHistory } from './migration-history';
import { parseGeneratedModuleDatabaseDefinitions } from './module-database';
import {
  type ModuleSourceProfile,
  type ResolvedSourceProfile,
} from './module-profile';
import { sourceVerificationEnvironment } from './module-profile';
import { captureNativeTraceDependencies } from './native-trace-dependencies';
import {
  type RuntimeStorageTraceAudit,
  assertNoRuntimeStorageTraces,
} from './private-runtime-tracing';
import {
  type SnapshotFile,
  materializeSnapshot,
  planSnapshot,
} from './source-snapshot';
import assert from 'node:assert/strict';
import {
  type ChildProcess,
  execFile,
  execFileSync,
  spawn,
} from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { promisify } from 'node:util';

export { localPreviewArtifacts };

const execute = promisify(execFile);
export type LocalPreviewMode = 'development' | 'production';
export interface LocalProductionBuild {
  readonly buildId: string;
  readonly manifests: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  }[];
}
export interface LocalApplicationPreview {
  readonly root: string;
  readonly mode: LocalPreviewMode;
  readonly productionBuild: LocalProductionBuild | null;
  readonly baseUrl: string;
  readonly websocketUrl: string;
  readonly artifacts: string;
  readonly database: ReturnType<typeof createPostgresClient>;
  readonly sourceManifestSha256: string;
  /** Fresh fixture-only encryption material, never copied from the owner environment or included in receipts. */
  readonly fixtureEncryptionKey: string;
}
export interface LocalPreviewDatabaseFixture {
  readonly database: ReturnType<typeof createPostgresClient>;
  readonly baseUrl: string;
  readonly websocketUrl: string;
}
export type LocalPreviewDatabasePreparation = (
  fixture: Readonly<LocalPreviewDatabaseFixture>
) => Promise<void>;
export type LocalProductionBuildCapture = (
  preview: Readonly<
    LocalApplicationPreview & {
      mode: 'production';
      productionBuild: LocalProductionBuild;
      runtimeStorageTraceAudit: RuntimeStorageTraceAudit;
    }
  >
) => Promise<void>;
export function localPreviewAdminUrl(raw: string | undefined): URL {
  const url = new URL(raw ?? 'postgres://postgres@127.0.0.1:5432/postgres');
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/postgres' ||
    url.search !== '' ||
    url.hash !== ''
  )
    throw new Error(
      'Preview requires TEST_DB_URL to be a loopback postgres admin database'
    );
  return url;
}

export function previewCompilerRoot(
  project: string,
  dependencies: string
): string {
  let common = dirname(dependencies);
  while (
    relative(common, project).startsWith('..') ||
    isAbsolute(relative(common, project))
  ) {
    const parent = dirname(common);
    if (parent === common)
      throw new Error(
        'Preview source and dependencies must share a filesystem volume'
      );
    common = parent;
  }
  return common;
}
export function localPreviewCompiledRuntime(
  value: unknown,
  mode: LocalPreviewMode
): boolean {
  if (value !== undefined && typeof value !== 'boolean')
    throw new Error('Compiled runtime mode must be boolean');
  if (value === true && mode !== 'production')
    throw new Error('Compiled runtime packaging requires production mode');
  return value === true;
}

export function localPreviewBuildHeapMiB(
  value: unknown,
  mode: LocalPreviewMode
): number | undefined {
  if (value === undefined) return undefined;
  if (
    mode !== 'production' ||
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 4096 ||
    value > 8192
  )
    throw new Error(
      'Preview build heap must be 4096 to 8192 MiB in production'
    );
  return value;
}
export function localPreviewCompilerWrapper(
  compilerRoot: string,
  compiledRuntime = false
): string {
  return (
    [
      "import original from './next.config.preview-source';",
      ...(compiledRuntime
        ? [
            "import { withCompiledRuntimeTracing } from './scripts/indigo/compiled-runtime-tracing';",
          ]
        : []),
      "import type { NextConfig } from 'next';",
      'type OriginalConfig = NextConfig | ((phase: string, context: { defaultConfig: NextConfig }) => NextConfig | Promise<NextConfig>);',
      'const configured: OriginalConfig = original;',
      'export default async function preview(phase:string,context:{defaultConfig:NextConfig}){',
      "const value=typeof configured==='function'?await configured(phase,context):configured;",
      'const adapted={...value,' +
        (compiledRuntime
          ? 'outputFileTracingRoot:' + JSON.stringify(compilerRoot) + ','
          : '') +
        'turbopack:{...value.turbopack,root:' +
        JSON.stringify(compilerRoot) +
        '}};return ' +
        (compiledRuntime
          ? 'withCompiledRuntimeTracing(adapted,{projectRoot:process.cwd()})'
          : 'adapted') +
        ';}',
    ].join('\n') + '\n'
  );
}
/** Local-only CSS for the two starter fonts. Unknown requests still fail in Next. */
export function localPreviewFontFixture(
  value: unknown,
  mode: LocalPreviewMode
) {
  if (value === undefined || value === false) return null;
  if (value !== true || mode !== 'production')
    throw new Error('Offline fonts require a production preview');
  return Object.fromEntries(
    ['Geist', 'Geist+Mono'].map((name) => [
      'https://fonts.googleapis.com/css2?family=' +
        name +
        ':wght@100..900&display=swap',
      '/* latin */\n@font-face {font-family: Fixture;src: local("Arial");font-style: normal;font-weight: 100 900;}',
    ])
  );
}
export function localPreviewBuildCommand(
  modules: string,
  compiledRuntime: boolean
): { executable: string; args: string[] } {
  return compiledRuntime
    ? {
        executable: 'node',
        args: [
          join(modules, 'next', 'dist', 'bin', 'next'),
          'build',
          '--webpack',
        ],
      }
    : { executable: 'bun', args: ['--no-install', 'x', 'next', 'build'] };
}
function adaptPreviewCompiler(
  project: string,
  dependencies: string,
  compiledRuntime: boolean
) {
  const compilerRoot = previewCompilerRoot(project, dependencies);
  const config = join(project, 'next.config.ts'),
    original = readFileSync(config);
  renameSync(config, join(project, 'next.config.preview-source.ts'));
  const wrapper = localPreviewCompilerWrapper(compilerRoot, compiledRuntime);
  writeFileSync(config, wrapper, { flag: 'wx' });
  return {
    compilerRoot,
    originalSha256: createHash('sha256').update(original).digest('hex'),
    wrapperSha256: createHash('sha256').update(wrapper).digest('hex'),
  };
}
export function collectLocalApplicationSource(
  root: string,
  { compiledRuntime = false }: { compiledRuntime?: boolean } = {}
): SnapshotFile[] {
  if (
    !isAbsolute(root) ||
    realpathSync(root) !== resolve(root) ||
    lstatSync(root).isSymbolicLink()
  )
    throw new Error('Preview source root must be absolute and canonical');
  const files: SnapshotFile[] = [];
  let bytes = 0;
  const blocked = new Set([
    'node_modules',
    '.private-storage',
    '.git',
    '.agent-tmp',
  ]);
  function visit(relative: string): void {
    const absolute = join(root, relative),
      stat = lstatSync(absolute);
    if (stat.isSymbolicLink())
      throw new Error('Preview source refuses symlinks: ' + relative);
    if (stat.isDirectory()) {
      for (const name of readdirSync(absolute).sort()) {
        const sourceCode = relative === 'src' || relative.startsWith('src/');
        const discoveryRoute =
          name === '.well-known' &&
          (relative === 'src/app' || relative.startsWith('src/app/'));
        if (
          blocked.has(name) ||
          (name === 'uploads' && !sourceCode) ||
          (name.startsWith('.') && !discoveryRoute)
        )
          continue;
        visit(relative + '/' + name);
      }
    } else if (stat.isFile()) {
      // Drizzle Kit uses these to generate new migrations. Neither the app
      // nor the migration runner needs historical schema snapshots.
      if (/^drizzle\/meta\/[0-9]{4}_snapshot\.json$/.test(relative)) return;
      // Archived engineering reports are never preview inputs. Keep current
      // root receipts for the ordinary preview and localized data in both.
      if (
        (compiledRuntime || relative.startsWith('docs/archive/')) &&
        isRootDocumentationReceipt(relative)
      )
        return;
      if (stat.size > 32 * 1024 * 1024)
        throw new Error('Preview source file exceeds size limit');
      bytes += stat.size;
      if (bytes > 128 * 1024 * 1024 || files.length >= 20000)
        throw new Error('Preview source exceeds limits');
      files.push({
        path: relative,
        content: readFileSync(absolute),
        executable: false,
      });
    }
  }
  for (const folder of [
    'src',
    'scripts',
    'i18n',
    'locales',
    'emails',
    'public',
    'content',
    'docs',
    'migration',
    'drizzle',
  ])
    if (existsSync(join(root, folder))) visit(folder);
  for (const file of [
    'package.json',
    'bun.lock',
    'bun.lockb',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'tsconfig.json',
    'next-env.d.ts',
    'next.config.ts',
    'server.ts',
    'indigo.config.ts',
    'indigo.project.json',
    'postcss.config.mjs',
    'drizzle.config.ts',
  ])
    if (existsSync(join(root, file))) visit(file);
  return files;
}
async function command(
  root: string,
  env: NodeJS.ProcessEnv,
  executable: string,
  args: string[],
  log: string,
  timeoutMs = 180000
): Promise<void> {
  const output = createWriteStream(log, { flags: 'wx' });
  let child: ChildProcess | undefined,
    timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((accept, reject) => {
      output.once('error', reject);
      child = spawn(executable, args, {
        cwd: root,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.pipe(output, { end: false });
      child.stderr?.pipe(output, { end: false });
      timer = setTimeout(
        () =>
          reject(new Error('Preview command timed out; inspect the owned log')),
        timeoutMs
      );
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0
          ? accept()
          : reject(new Error('Preview command failed; inspect the owned log'))
      );
    });
  } finally {
    clearTimeout(timer);
    try {
      if (child) await stopOwned(child);
    } finally {
      await new Promise<void>((accept) => output.end(accept));
    }
  }
}
/** These taskkill results still require checking the reported descendants after parent exit. */
export function localPreviewUnconfirmedDescendants(
  stderr: string
): number[] | null {
  const descendants = stderr
    .trim()
    .split(/\r?\n(?=ERROR:)/)
    .map((block) =>
      /^ERROR: The process with PID ([1-9][0-9]*) \(child process of PID [1-9][0-9]*\) could not be terminated\.\r?\nReason: (?:The operation attempted is not supported|There is no running instance of the task)\.$/.exec(
        block.trim()
      )
    );
  return descendants.every((match) => match !== null)
    ? descendants.map((match) => Number(match?.[1]))
    : null;
}

async function stopOwned(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid)
    return;
  const completion = new Promise<void>((accept) =>
    child.once('exit', () => accept())
  );
  let unconfirmedDescendants: number[] = [];
  if (process.platform === 'win32') {
    // The live child handle, not a port scan or a saved PID, is the ownership evidence.
    try {
      await execute('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 15000,
      });
    } catch (error) {
      const stderr =
        error &&
        typeof error === 'object' &&
        'stderr' in error &&
        typeof error.stderr === 'string'
          ? error.stderr.trim()
          : '';
      const descendants = localPreviewUnconfirmedDescendants(stderr);
      if (descendants) unconfirmedDescendants = descendants;
      else if (child.exitCode === null && child.signalCode === null)
        throw error;
    }
  } else child.kill('SIGTERM');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      completion,
      new Promise<never>((_accept, reject) => {
        timer = setTimeout(
          () => reject(new Error('Owned preview process did not exit')),
          20000
        );
      }),
    ]);
    const descendantsDeadline = Date.now() + 3000;
    for (const pid of unconfirmedDescendants) {
      for (;;) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (
            error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === 'ESRCH'
          )
            break;
          throw error;
        }
        if (Date.now() >= descendantsDeadline)
          throw new Error('An owned preview descendant did not exit');
        await new Promise<void>((accept) => setTimeout(accept, 100));
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

export function localPreviewMode(value: unknown): LocalPreviewMode {
  if (value === undefined || value === 'development') return 'development';
  if (value === 'production') return 'production';
  throw new Error('Local preview mode must be development or production');
}
export function readLocalProductionBuild(root: string): LocalProductionBuild {
  const paths = [
    '.next/BUILD_ID',
    '.next/build-manifest.json',
    '.next/routes-manifest.json',
    '.next/required-server-files.json',
    '.next/server/app-paths-manifest.json',
  ];
  const manifests = paths.map((path) => {
    const file = join(root, path),
      stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      realpathSync(file) !== resolve(file) ||
      stat.size < 1 ||
      stat.size > 32 * 1024 * 1024
    )
      throw new Error('Invalid local production build manifest');
    const bytes = readFileSync(file);
    return Object.freeze({
      path,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    });
  });
  const buildId = readFileSync(join(root, '.next/BUILD_ID'), 'utf8').trim();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(buildId))
    throw new Error('Invalid local production build ID');
  return Object.freeze({ buildId, manifests: Object.freeze(manifests) });
}
/** Cookies are host-scoped: both listeners must use the same canonical loopback name. */
export function localPreviewOrigins(port: number, websocketPort: number) {
  if (
    ![port, websocketPort].every(
      (value) => Number.isInteger(value) && value > 0 && value <= 65535
    ) ||
    port === websocketPort
  )
    throw new Error('Preview listeners require distinct valid ports');
  return Object.freeze({
    baseUrl: 'http://localhost:' + port,
    websocketUrl: 'ws://localhost:' + websocketPort + '/ws',
  });
}
export function localPreviewServerRole(value: unknown): 'api' | 'all' {
  if (value === undefined || value === 'api') return 'api';
  if (value === 'all') return 'all';
  throw new Error('Local preview server role must be api or all');
}
/** Real current application source with no copied secrets/data, a fresh database and only owned processes. */
export async function withLocalApplicationPreview<T>(
  options: {
    root: string;
    artifacts: string;
    adminUrl?: string;
    serverRole?: 'api' | 'all';
    /** Use the captured project's configured brand in public browser checks. */
    projectBranding?: boolean;
    /** Explicit boolean startup flags for the isolated MOCK_AI application only. */
    featureFlags?: Readonly<Record<string, boolean>>;
    mode?: LocalPreviewMode;
    dependencyRoot?: string;
    sourceProfile?: ModuleSourceProfile | 'installed';
    /** Match the launching Bun binary and compile both entries against the installed selection. */
    installedCompilerSha256?: string;
    /** Build and launch the inspected API package in a sibling with no ancestor dependencies. */
    detachedRuntime?: boolean;
    compiledRuntime?: boolean;
    buildHeapMiB?: number;
    offlineFonts?: boolean;
    runtimeEntry?: LocalPreviewRuntimeEntryOptions;
    migrationEntry?: boolean;
    /** Trusted synthetic fixture setup after normal migrations and before any build or application startup. */
    prepareDatabase?: LocalPreviewDatabasePreparation;
    /** Retain completed build inputs before application startup and owned source cleanup. */
    afterProductionBuild?: LocalProductionBuildCapture;
    /** Explicit development-only merchant substitution, never a release qualification. */
    paymentFixture?: LocalPreviewPaymentFixture;
  },
  run: (preview: LocalApplicationPreview) => Promise<T>
): Promise<{
  result: T;
  mode: LocalPreviewMode;
  productionBuild: LocalProductionBuild | null;
  runtimeStorageTraceAudit: RuntimeStorageTraceAudit | null;
  sourceFiles: number;
  sourceProfile: ResolvedSourceProfile | null;
  dependencySnapshot: {
    digest: string;
    packages: number;
    files: number;
    bytes: number;
  } | null;
  sourceManifestSha256: string;
  runtimeEntry: Awaited<
    ReturnType<typeof retainLocalPreviewRuntimeEntry>
  > | null;
  migrationEntry: Awaited<
    ReturnType<typeof retainLocalPreviewRuntimeEntry>
  > | null;
  paymentFixture: ReturnType<typeof prepareLocalPreviewPayment>['receipt'];
  detachedPackage: ReturnType<typeof assembleDetachedPreview>['summary'] | null;
  compiledExecution: null | { orm: number; moduleSql: number };
  offlineFonts: boolean;
  runtimePatch: false;
  featureFlags: Readonly<Record<string, boolean>>;
  compilerAdaptation: {
    compilerRoot: string;
    originalSha256: string;
    wrapperSha256: string;
  };
  applicationDatabaseChanged: false;
  ownedProcessStopped: true;
  disposableDatabaseRemoved: true;
  sourceCopyRemoved: true;
}> {
  const prepareDatabase = options.prepareDatabase;
  const featureFlags = localPreviewFeatureFlags(options.featureFlags);
  if (options.paymentFixture && Object.keys(featureFlags.receipt).length)
    throw new Error(
      'Normal startup flags cannot be combined with substituted fixture startup'
    );
  if (prepareDatabase !== undefined && typeof prepareDatabase !== 'function')
    throw new Error('Preview database preparation must be a function');
  const serverRole = localPreviewServerRole(options.serverRole);
  const mode = localPreviewMode(options.mode);
  const fontFixture = localPreviewFontFixture(options.offlineFonts, mode);
  const buildHeapMiB = localPreviewBuildHeapMiB(options.buildHeapMiB, mode);
  const afterProductionBuild = options.afterProductionBuild;
  if (
    afterProductionBuild !== undefined &&
    typeof afterProductionBuild !== 'function'
  )
    throw new Error('Production build capture must be a function');
  if (afterProductionBuild !== undefined && mode !== 'production')
    throw new Error('Production build capture requires production mode');
  const compiledRuntime = localPreviewCompiledRuntime(
    options.compiledRuntime,
    mode
  );
  const installedCompiler = options.installedCompilerSha256;
  if (
    installedCompiler !== undefined &&
    (typeof installedCompiler !== 'string' ||
      !/^[a-f0-9]{64}$/.test(installedCompiler) ||
      options.sourceProfile !== 'installed' ||
      !compiledRuntime ||
      options.runtimeEntry !== undefined ||
      options.migrationEntry !== undefined)
  )
    throw new Error(
      'Installed compiler requires the installed profile and exclusive compiled capture'
    );
  if (
    options.detachedRuntime !== undefined &&
    (typeof options.detachedRuntime !== 'boolean' ||
      (options.detachedRuntime &&
        (!installedCompiler ||
          mode !== 'production' ||
          serverRole !== 'api' ||
          options.dependencyRoot !== undefined ||
          afterProductionBuild !== undefined)))
  )
    throw Error(
      'Detached runtime requires an installed production API compiler with local dependencies and exclusive capture'
    );
  const explicitRuntime = localPreviewRuntimeEntryOption(
    options.runtimeEntry,
    compiledRuntime
  );
  const captureMigration =
    installedCompiler !== undefined ||
    localPreviewMigrationEntryOption(options.migrationEntry, explicitRuntime);
  const root = realpathSync(options.root),
    artifacts = localPreviewArtifacts(options.artifacts);
  for (const marker of [
    'AGENTS.md',
    'server.ts',
    'indigo.config.ts',
    'drizzle/meta/_journal.json',
  ])
    if (!existsSync(join(root, marker)))
      throw new Error('Expected an installed Indigo application');
  const adminUrl = localPreviewAdminUrl(options.adminUrl);
  if (options.detachedRuntime) assertDetachedPreviewParent(artifacts);
  const selectedDependencies =
    options.dependencyRoot === undefined
      ? null
      : captureLocalPreviewDependencies(root, options.dependencyRoot);
  const selectedSource = await selectLocalPreviewProfile(
    root,
    collectLocalApplicationSource(root, { compiledRuntime }),
    options.sourceProfile
  );
  let runtimeEntryOptions = explicitRuntime;
  if (installedCompiler !== undefined) {
    if (!selectedSource.profile) throw new Error('Installed profile missing');
    runtimeEntryOptions = localPreviewRuntimeEntryOption(
      {
        compilerExecutable: realpathSync(process.execPath),
        compilerSha256: installedCompiler,
        profile: selectedSource.profile,
      },
      compiledRuntime
    );
  }
  assertPreviewRuntimeProfile(
    selectedSource.profile,
    runtimeEntryOptions?.profile
  );
  const payment = prepareLocalPreviewPayment({
    files: selectedSource.files,
    fixture: options.paymentFixture,
    mode,
    compiledRuntime,
  });
  const files = payment.files;
  if (selectedDependencies)
    assertPreviewDependencySource(files, selectedDependencies.manifest);
  const revision = execFileSync(
    'git',
    ['-c', 'safe.directory=' + root.replaceAll('\\', '/'), 'rev-parse', 'HEAD'],
    {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    }
  ).trim();
  const work = mkdtempSync(join(artifacts, 'application-source-')),
    target = join(work, 'app');
  const { plan, modules } = (() => {
    try {
      const plan = planSnapshot(
        { sourceRoot: root, revision, prefix: '', files },
        target
      );
      materializeSnapshot(plan);
      if (payment.receipt)
        writeFileSync(
          join(artifacts, 'payment-fixture.json'),
          JSON.stringify(payment.receipt, null, 2) + '\n',
          { flag: 'wx' }
        );
      if (readdirSync(target).some((name) => name.startsWith('.env')))
        throw new Error('Preview unexpectedly contains an environment file');
      const modules =
        selectedDependencies?.root ?? realpathSync(join(root, 'node_modules'));
      if (selectedDependencies)
        writeFileSync(
          join(artifacts, 'dependency-snapshot.json'),
          JSON.stringify(selectedDependencies.manifest, null, 2) + '\n',
          { flag: 'wx' }
        );
      return { plan, modules };
    } catch (error) {
      const owned = resolve(work);
      if (
        !owned.startsWith(artifacts + sep + 'application-source-') ||
        lstatSync(owned).isSymbolicLink()
      )
        throw new Error('Unexpected source planning cleanup path');
      rmSync(owned, { recursive: true });
      throw error;
    }
  })();
  const link = join(target, 'node_modules');
  const name = 'indigo_test_application_' + randomUUID().replaceAll('-', '');
  assert.match(name, /^indigo_test_application_[a-f0-9]{32}$/);
  const databaseUrl = new URL(adminUrl);
  databaseUrl.pathname = '/' + name;
  const admin = createPostgresClient(adminUrl.href, {
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
  });
  let database: ReturnType<typeof createPostgresClient> | undefined,
    created = false,
    linked = false,
    child: ChildProcess | undefined,
    portLease: Awaited<ReturnType<typeof reserveLocalPreviewPorts>> | undefined,
    portAllocationError: unknown;
  let serverLog: ReturnType<typeof createWriteStream> | undefined;
  try {
    symlinkSync(
      modules,
      link,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    linked = true;
    if (selectedSource.profile) {
      await command(
        target,
        sourceVerificationEnvironment(process.env),
        'bun',
        ['--no-env-file', '--no-install', 'run', 'scripts/sync-modules.ts'],
        join(artifacts, 'profile-sync.log')
      );
      for (const omitted of [
        ...selectedSource.profile.omittedModules.map((id) => 'src/' + id),
        ...selectedSource.profile.omittedProjectFiles,
      ])
        if (existsSync(join(target, omitted)))
          throw new Error(
            'Omitted profile source survived preview sync: ' + omitted
          );
      writeFileSync(
        join(artifacts, 'profile-selection.json'),
        JSON.stringify(selectedSource.profile, null, 2) + '\n',
        { flag: 'wx' }
      );
    }
    const compilerAdaptation = adaptPreviewCompiler(
      target,
      modules,
      compiledRuntime
    );
    const runtimeEntry = runtimeEntryOptions
      ? await retainLocalPreviewRuntimeEntry({
          root: target,
          artifacts,
          revision,
          sourceManifestSha256: createHash('sha256')
            .update(readFileSync(join(target, 'indigo-source-manifest.json')))
            .digest('hex'),
          options: runtimeEntryOptions,
        })
      : null;
    const migrationEntry =
      captureMigration && runtimeEntryOptions
        ? await retainLocalPreviewRuntimeEntry({
            root: target,
            artifacts,
            revision,
            sourceManifestSha256: createHash('sha256')
              .update(readFileSync(join(target, 'indigo-source-manifest.json')))
              .digest('hex'),
            options: runtimeEntryOptions,
            entry: 'migration',
          })
        : null;
    if (
      runtimeEntry &&
      migrationEntry &&
      runtimeEntry.sourceSha256 !== migrationEntry.sourceSha256
    )
      throw new Error('Compiled preview entries have different sources');
    try {
      portLease = await reserveLocalPreviewPorts();
    } catch (error) {
      portAllocationError = error;
      throw error;
    }
    const { httpPort: port, websocketPort: wsPort } = portLease;
    // NextURL normalizes loopback IPs to localhost; keep rewrites on this origin.
    const { baseUrl, websocketUrl } = localPreviewOrigins(port, wsPort);
    const fixtureEncryptionKey = randomBytes(32).toString('hex');
    const env: NodeJS.ProcessEnv = {
      ...sourceVerificationEnvironment(process.env),
      NODE_ENV: mode,
      DATABASE_URL: databaseUrl.href,
      DB_POOL_SIZE: '4',
      DB_CONNECT_TIMEOUT_MS: '5000',
      BETTER_AUTH_SECRET: randomBytes(48).toString('hex'),
      BETTER_AUTH_URL: baseUrl,
      NEXT_PUBLIC_APP_URL: baseUrl,
      NEXT_PUBLIC_WS_URL: websocketUrl,
      NEXT_PUBLIC_SITE_NAME: options.projectBranding
        ? undefined
        : 'Local module verification',
      NEXT_PUBLIC_ORGANIZATIONS_VISIBLE: 'false',
      NEXT_PUBLIC_SUPPORT_CHAT_ENABLED: 'false',
      PORT: String(port),
      WS_PORT: String(wsPort),
      INDIGO_PREVIEW_LOOPBACK: '1',
      HOSTNAME: new URL(baseUrl).hostname,
      SERVER_ROLE: serverRole,
      ENCRYPTION_KEY: fixtureEncryptionKey,
      MOCK_AI: 'true',
      EMAIL_DRY_RUN: '1',
      NEXT_TELEMETRY_DISABLED: '1',
      GENERATION_TRANSLATION_ENABLED: 'false',
      GENERATION_SCENE_REWRITE_ENABLED: 'false',
      STANDALONE_GENERATORS_ENABLED: 'false',
      GENERATOR_BATCHES_ENABLED: 'false',
      ...featureFlags.environment,
      TEMP: artifacts,
      TMP: artifacts,
      TMPDIR: artifacts,
    };
    writeFileSync(
      join(artifacts, 'preview-ownership.json'),
      JSON.stringify({
        formatVersion: 1,
        databaseName: name,
        sourceRoot: target,
        sourceManifestSha256: plan.manifest.digest,
        httpOrigin: baseUrl,
        websocketOrigin: websocketUrl,
      }) + '\n',
      { flag: 'wx' }
    );
    await admin.unsafe('CREATE DATABASE "' + name + '"');
    created = true;
    database = createPostgresClient(databaseUrl.href, {
      max: 4,
      connect_timeout: 5,
      onnotice: () => {},
    });
    let compiledExecution = null;
    const executable = installedCompiler
      ? realpathSync(process.execPath)
      : 'bun';
    if (installedCompiler && (!runtimeEntry || !migrationEntry))
      throw new Error('Missing paired compilation');
    const migration =
      installedCompiler && migrationEntry
        ? stagePreviewEntry({
            root: target,
            artifacts,
            entry: 'migration',
            ...migrationEntry,
          })
        : 'src/scripts/migrate.ts';
    const intendedHistory = installedCompiler
      ? {
          orm: expectedOrmHistory(
            readFileSync(join(target, 'drizzle/meta/_journal.json')),
            plan.manifest.files
          ),
          modules: parseGeneratedModuleDatabaseDefinitions(
            readFileSync(
              join(target, 'src/generated/module-database.ts'),
              'utf8'
            )
          ),
        }
      : null;
    const migrateArgs = ['--no-install', '--no-env-file', 'run', migration];
    await command(
      target,
      env,
      executable,
      migrateArgs,
      join(artifacts, 'migration.log')
    );
    if (installedCompiler) {
      const db = database;
      const history = async () => ({
        orm: await db.unsafe(
          'SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id LIMIT 10001'
        ),
        moduleSql: await db.unsafe(
          'SELECT id,module_id,migration_id,sha256,applied_at FROM drizzle.indigo_module_migrations ORDER BY module_id,migration_id LIMIT 10001'
        ),
      });
      const first = await history();
      if (!intendedHistory) throw new Error('Missing compiled migration plan');
      checkMigrationHistory(
        intendedHistory.orm,
        intendedHistory.modules,
        first
      );
      if (
        !first.orm.length ||
        first.orm.length > 10000 ||
        first.moduleSql.length > 10000
      )
        throw new Error('Unexpected preview migration history');
      await command(
        target,
        env,
        executable,
        migrateArgs,
        join(artifacts, 'migration-repeat.log')
      );
      assert.deepEqual(
        JSON.stringify(await history()),
        JSON.stringify(first),
        'Migration history changed on repeat'
      );
      compiledExecution = {
        orm: first.orm.length,
        moduleSql: first.moduleSql.length,
      };
    }
    if (prepareDatabase) {
      const preparationReceipt = join(artifacts, 'database-preparation.json');
      writeFileSync(
        preparationReceipt,
        JSON.stringify({ started: true, completed: false }) + '\n',
        { flag: 'wx' }
      );
      await prepareDatabase(Object.freeze({ database, baseUrl, websocketUrl }));
      writeFileSync(
        preparationReceipt,
        JSON.stringify({ started: true, completed: true }) + '\n'
      );
    }
    let detached: ReturnType<typeof assembleDetachedPreview> | undefined;
    let productionBuild: LocalProductionBuild | null = null;
    let runtimeStorageTraceAudit: RuntimeStorageTraceAudit | null = null;
    const dependencyProof =
      mode === 'production'
        ? captureNativeTraceDependencies(target, modules)
        : undefined;
    if (mode === 'production') {
      const buildCommand = localPreviewBuildCommand(modules, compiledRuntime);
      const buildEnv: NodeJS.ProcessEnv = { ...env };
      if (buildHeapMiB !== undefined)
        buildEnv.NODE_OPTIONS = '--max-old-space-size=' + buildHeapMiB;
      if (fontFixture) {
        const fixturePath = join(artifacts, 'offline-fonts.json');
        writeFileSync(fixturePath, JSON.stringify(fontFixture), { flag: 'wx' });
        buildEnv.NEXT_FONT_GOOGLE_MOCKED_RESPONSES = fixturePath;
      }
      await command(
        target,
        buildEnv,
        buildCommand.executable,
        buildCommand.args,
        join(artifacts, 'production-build.log'),
        900000
      );
      const tracePolicy = compiledRuntime
        ? applyCompiledRuntimeTracePolicy({
            projectRoot: target,
            privateRuntimeStorage: {},
          })
        : undefined;
      if (tracePolicy)
        writeFileSync(
          join(artifacts, 'compiled-trace-policy.json'),
          JSON.stringify(tracePolicy, null, 2) + '\n',
          { flag: 'wx' }
        );
      productionBuild = readLocalProductionBuild(target);
      runtimeStorageTraceAudit = assertNoRuntimeStorageTraces(
        { projectRoot: target },
        dependencyProof
      );
      if (options.detachedRuntime) {
        if (!tracePolicy || !runtimeEntry || !selectedSource.profile)
          throw Error('Missing production capture');
        detached = assembleDetachedPreview({
          project: root,
          artifacts,
          root: target,
          manifest: plan.manifest,
          profile: selectedSource.profile,
          receiptSha256: runtimeEntry.receiptSha256,
          traces: tracePolicy,
          traceCount: runtimeStorageTraceAudit.traceFiles,
        });
        assert.deepEqual(
          readLocalProductionBuild(detached.directory),
          productionBuild
        );
      }
      if (afterProductionBuild) {
        const captureReceipt = join(artifacts, 'after-production-build.json');
        writeFileSync(
          captureReceipt,
          JSON.stringify({ started: true, completed: false }) + '\n',
          { flag: 'wx' }
        );
        await afterProductionBuild(
          Object.freeze({
            root: target,
            mode,
            productionBuild,
            runtimeStorageTraceAudit,
            baseUrl,
            websocketUrl,
            artifacts,
            database,
            sourceManifestSha256: plan.manifest.digest,
            fixtureEncryptionKey,
          })
        );
        assert.deepEqual(readLocalProductionBuild(target), productionBuild);
        assert.deepEqual(
          assertNoRuntimeStorageTraces(
            { projectRoot: target },
            dependencyProof
          ),
          runtimeStorageTraceAudit
        );
        writeFileSync(
          captureReceipt,
          JSON.stringify({ started: true, completed: true }) + '\n'
        );
      }
    }
    serverLog = createWriteStream(join(artifacts, 'server.log'), {
      flags: 'wx',
    });
    await portLease.release();
    let server = 'server.ts';
    const executionRoot = detached?.directory ?? target;
    if (detached) server = 'start.mjs';
    else if (installedCompiler && runtimeEntry) {
      stagePreviewEntry({
        root: target,
        artifacts,
        entry: 'server',
        ...runtimeEntry,
      });
      server = 'preview-launcher.mjs';
      writeFileSync(join(target, server), compiledRuntimeLauncher(), {
        flag: 'wx',
      });
    }
    child = spawn(
      executable,
      ['--no-install', '--no-env-file', 'run', server],
      {
        cwd: executionRoot,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    writeFileSync(
      join(artifacts, 'preview-process.json'),
      JSON.stringify({
        formatVersion: 1,
        pid: child.pid ?? null,
        sourceRoot: executionRoot,
      }) + '\n',
      { flag: 'wx' }
    );
    child.stdout?.pipe(serverLog, { end: false });
    child.stderr?.pipe(serverLog, { end: false });
    let spawnFailure: Error | undefined;
    child.once('error', (error) => {
      spawnFailure = error;
    });
    const deadline = Date.now() + 180000;
    for (;;) {
      if (spawnFailure) throw spawnFailure;
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(
          'Owned preview exited before readiness; inspect server.log'
        );
      if (Date.now() >= deadline) {
        try {
          const diagnostic = await readPreviewStartupDiagnostic(
            (statement) => {
              if (!database) throw new Error('Disposable database unavailable');
              return database.unsafe(statement);
            },
            {
              pid: child.pid ?? null,
              exitCode: child.exitCode,
              signalCode: child.signalCode,
            }
          );
          writeFileSync(
            join(artifacts, 'startup-timeout.json'),
            JSON.stringify(diagnostic, null, 2) + '\n',
            { flag: 'wx' }
          );
        } catch {
          /* Diagnostics must not replace the startup failure or prevent cleanup. */
        }
        throw new Error(
          'Owned preview did not become ready; inspect server.log'
        );
      }
      try {
        const response = await fetch(baseUrl + '/dashboard/login', {
          signal: AbortSignal.timeout(3000),
          redirect: 'manual',
        });
        if (response.status === 200) {
          await response.body?.cancel();
          break;
        }
        await response.body?.cancel();
      } catch {
        /* Startup observation may time out while the same child compiles. */
      }
      await new Promise((accept) => setTimeout(accept, 500));
    }
    const result = await run({
      root: executionRoot,
      mode,
      productionBuild,
      baseUrl,
      websocketUrl,
      artifacts,
      database,
      sourceManifestSha256: plan.manifest.digest,
      fixtureEncryptionKey,
    });
    if (productionBuild) {
      assert.deepEqual(readLocalProductionBuild(target), productionBuild);
      assert.deepEqual(
        assertNoRuntimeStorageTraces({ projectRoot: target }, dependencyProof),
        runtimeStorageTraceAudit
      );
    }
    return {
      result,
      mode,
      productionBuild,
      runtimeStorageTraceAudit,
      sourceFiles: files.length,
      sourceProfile: selectedSource.profile,
      dependencySnapshot: selectedDependencies
        ? {
            digest: selectedDependencies.manifest.digest,
            packages: selectedDependencies.manifest.packages.length,
            files: selectedDependencies.manifest.files.length,
            bytes: selectedDependencies.manifest.bytes,
          }
        : null,
      sourceManifestSha256: plan.manifest.digest,
      runtimeEntry,
      migrationEntry,
      paymentFixture: payment.receipt,
      detachedPackage: detached?.summary ?? null,
      compiledExecution,
      offlineFonts: fontFixture !== null,
      runtimePatch: false,
      featureFlags: featureFlags.receipt,
      compilerAdaptation,
      applicationDatabaseChanged: false,
      ownedProcessStopped: true,
      disposableDatabaseRemoved: true,
      sourceCopyRemoved: true,
    };
  } finally {
    let cleanupError: unknown;
    let ownedProcessStopped = false,
      disposableDatabaseRemoved = false,
      sourceCopyRemoved = false;
    try {
      if (child) await stopOwned(child);
      await releaseLocalPreviewPorts(portLease, portAllocationError);
      ownedProcessStopped = true;
    } catch (error) {
      cleanupError = error;
    }
    try {
      if (serverLog)
        await new Promise<void>((accept) => serverLog?.end(accept));
      if (database) await database.end({ timeout: 5 });
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      if (!ownedProcessStopped)
        throw new Error(
          'Owned preview process is still live; source and database were retained'
        );
      if (created)
        await admin.unsafe('DROP DATABASE "' + name + '" WITH (FORCE)');
      const rows = await admin.unsafe(
        'SELECT datname FROM pg_database WHERE datname=$1 LIMIT 1',
        [name]
      );
      assert.equal(rows.length, 0);
      disposableDatabaseRemoved = true;
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      await admin.end({ timeout: 5 });
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      if (!ownedProcessStopped)
        throw new Error(
          'Owned preview process is still live; source copy was retained'
        );
      const actual = resolve(work);
      if (
        !actual.startsWith(artifacts + sep + 'application-source-') ||
        basename(actual) === 'application-source-' ||
        lstatSync(actual).isSymbolicLink()
      )
        throw new Error('Unexpected preview cleanup path');
      if (linked) {
        if (!lstatSync(link).isSymbolicLink() || realpathSync(link) !== modules)
          throw new Error('Preview dependency link changed');
        unlinkSync(link);
      }
      rmSync(actual, { recursive: true });
      sourceCopyRemoved = true;
    } catch (error) {
      cleanupError ??= error;
    }
    writeFileSync(
      join(artifacts, 'cleanup.json'),
      JSON.stringify({
        ownedProcessStopped,
        disposableDatabaseRemoved,
        sourceCopyRemoved,
      }) + '\n',
      { flag: 'wx' }
    );
    if (cleanupError !== undefined) throw cleanupError;
    assert.ok(
      ownedProcessStopped && disposableDatabaseRemoved && sourceCopyRemoved
    );
  }
}
