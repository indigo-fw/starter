/** Local source isolation; optional database checks use disposable verification databases. Never installs, commits or publishes. */
import {
  readEffectiveModuleConfigurations,
  renderEffectiveModuleConfiguration,
} from './indigo/effective-module-config';
import { prepareInstalledPreviewProfile } from './indigo/local-preview-profile';
import {
  type ModuleSourceProfile,
  checkProfileJson,
  profileJsonPins,
  profileSourceFiles,
  resolveSourceProfile,
  sourceVerificationEnvironment,
} from './indigo/module-profile';
import { requireProjectIntegrationModules } from './indigo/project-integrations';
import { REGISTRY } from './indigo/registry';
import { profileEntryChecks } from './indigo/runtime-entry-artifact';
import {
  type SnapshotFile,
  assertSnapshotPath,
  materializeSnapshot,
  planSnapshot,
} from './indigo/source-snapshot';
import { verifyModuleDatabase } from './indigo/verify-module-database';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

const root = realpathSync(process.cwd());
const argumentsToParse = process.argv.slice(2);
const requested = argumentsToParse.shift();
const databaseVerification = argumentsToParse.includes('--database');
if (databaseVerification)
  argumentsToParse.splice(argumentsToParse.indexOf('--database'), 1);
const communityVerification = argumentsToParse.includes('--community');
if (communityVerification)
  argumentsToParse.splice(argumentsToParse.indexOf('--community'), 1);
const entries = profileEntryChecks(argumentsToParse, requested);
argumentsToParse.splice(0, argumentsToParse.length, ...entries.args);
const extraSourceDirs: string[] = [];
while (argumentsToParse.length) {
  if (argumentsToParse.shift() !== '--source-dir')
    throw new Error('Unexpected verification option');
  const directory = argumentsToParse.shift();
  if (
    !directory ||
    !/^[a-z][a-z0-9_-]{0,63}$/.test(directory) ||
    ['node_modules', 'uploads', 'coverage', 'build', 'out'].includes(
      directory
    ) ||
    extraSourceDirs.includes(directory)
  )
    throw new Error('Expected a unique project source directory');
  assertSnapshotPath(directory);
  if (extraSourceDirs.length >= 8)
    throw new Error('Project source directory limit exceeded');
  extraSourceDirs.push(directory);
}
const sourceFiles: SnapshotFile[] = [];
let bytes = 0;
function read(path: string, typeScriptOnly = false): void {
  const absolute = join(root, path);
  const stat = lstatSync(absolute);
  if (stat.isSymbolicLink()) throw new Error('Source symlink refused: ' + path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(absolute).sort())
      read(path + '/' + name, typeScriptOnly);
    return;
  }
  if (!stat.isFile()) throw new Error('Unsupported source entry: ' + path);
  if (typeScriptOnly && !/\.(?:[cm]?ts|tsx)$/.test(path)) return;
  if (
    stat.size > 32 * 1024 * 1024 ||
    (bytes += stat.size) > 128 * 1024 * 1024 ||
    sourceFiles.length >= 20000
  )
    throw new Error('Source verification snapshot exceeds size limit');
  sourceFiles.push({
    path,
    content: readFileSync(absolute),
    executable: (stat.mode & 0o111) !== 0,
  });
}
for (const directory of extraSourceDirs) {
  if (!existsSync(join(root, directory)))
    throw new Error('Project source directory missing: ' + directory);
  if (['src', 'scripts', 'i18n', 'locales', 'emails'].includes(directory))
    throw new Error('Project source directory already included');
  read(directory, true);
  const pinFile = join(root, directory, 'indigo-profile.json');
  if (existsSync(pinFile)) {
    const stat = lstatSync(pinFile);
    if (!stat.isFile() || stat.size > 32768)
      throw new Error('Invalid source JSON manifest');
    const pins = profileJsonPins(readFileSync(pinFile));
    for (const pin of pins) {
      const path = directory + '/' + pin.name;
      read(path);
      const entry = sourceFiles.at(-1);
      if (!entry || entry.path !== path) throw new Error('Missing source JSON');
      checkProfileJson(pin, entry.content);
    }
  }
}
for (const dir of ['src', 'scripts', 'i18n', 'locales', 'emails'])
  if (existsSync(join(root, dir))) read(dir);
for (const path of [
  'indigo.config.ts',
  'package.json',
  'indigo.project.json',
  'tsconfig.json',
  'next-env.d.ts',
  'next.config.ts',
  'server.ts',
  'vitest.config.ts',
  'vitest.db.config.ts',
  'drizzle.config.ts',
  'eslint.config.mjs',
  'postcss.config.mjs',
])
  if (existsSync(join(root, path))) read(path);
const captured = readEffectiveModuleConfigurations(root, sourceFiles, REGISTRY);
const { configurations, manifests, integrations } = captured;
const installed = new Set(captured.installed.map((entry) => entry.id));
// Only the current install is the baseline. Source availability does not install another registry module.
const free = REGISTRY.filter(
  (entry) => entry.free === true && installed.has(entry.id)
).map((entry) => entry.id);
const paidChat = [
  'core-chat',
  'core-chat-scenes',
  'core-chat-progression',
  'core-chat-gifts',
  'core-reward-calendar',
];
const profiles: ModuleSourceProfile[] = [
  { name: 'free', modules: free, availablePaidModules: [] },
  {
    name: 'chat',
    modules: [...free, 'core-chat'],
    availablePaidModules: ['core-chat'],
  },
  ...paidChat.slice(1).map((id) => ({
    name: id.slice('core-'.length),
    modules: [...free, id],
    availablePaidModules: paidChat,
  })),
  {
    name: 'chat-all',
    modules: [...free, ...paidChat],
    availablePaidModules: paidChat,
  },
];
if (
  !requested ||
  (requested !== 'installed' &&
    requested !== '--all' &&
    !profiles.some((profile) => profile.name === requested))
)
  throw new Error(
    'Use installed, --all or one of: ' +
      profiles.map((profile) => profile.name).join(', ')
  );
// The installed profile is a separate, exact rehearsal. Never introduce
// optional paid products into the portable --all matrix.
if (requested === 'installed' && communityVerification)
  throw new Error('The installed profile cannot enable extra features');
const actual =
  requested === 'installed'
    ? prepareInstalledPreviewProfile({
        name: 'installed',
        installed: captured.installed,
        omittedModules: [],
        configurations,
        manifests,
        integrations,
        registry: REGISTRY,
        files: sourceFiles,
      })
    : undefined;
const selected = profiles.filter(
  (profile) => requested === '--all' || profile.name === requested
);
const plans = actual
  ? [actual.profile]
  : selected.map((profile) => {
      const plan = resolveSourceProfile(profile, REGISTRY, manifests);
      requireProjectIntegrationModules(integrations, plan.modules);
      return plan;
    });
if (
  communityVerification &&
  plans.some((plan) => !plan.modules.includes('core-chat'))
)
  throw new Error('--community requires paid chat in every selected profile');

const revision = execFileSync(
  'git',
  ['-c', 'safe.directory=' + root.replaceAll('\\', '/'), 'rev-parse', 'HEAD'],
  { cwd: root, encoding: 'utf8', windowsHide: true }
).trim();
if (!/^[0-9a-f]{40,64}$/.test(revision))
  throw new Error('Source revision unavailable');
const dependencyRoot = realpathSync(join(root, 'node_modules'));
const tsc = join(dependencyRoot, 'typescript', 'bin', 'tsc');
if (!existsSync(tsc))
  throw new Error('Existing local TypeScript dependency required');
async function run(
  command: string,
  args: string[],
  cwd: string
): Promise<void> {
  const env = sourceVerificationEnvironment(process.env);
  await new Promise<void>((accept, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: 'inherit',
      windowsHide: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 180000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('Profile verification timed out'));
      else if (code === 0) accept();
      else reject(new Error('Profile check failed with exit ' + code));
    });
  });
}
const temporary = mkdtempSync(join(tmpdir(), 'indigo-source-profile-'));
const dependencyLinks: string[] = [];
let successful = false;
try {
  for (const plan of plans) {
    const target = join(temporary, plan.name);
    const files = actual?.files ?? profileSourceFiles(sourceFiles, plan);
    if (!actual) {
      const config = renderEffectiveModuleConfiguration({
        configurations,
        selected: plan.modules,
        registry: REGISTRY,
        communityVerification,
      });
      files.push({
        path: 'indigo.config.ts',
        content: Buffer.from(config),
        executable: false,
      });
    }
    materializeSnapshot(
      planSnapshot({ sourceRoot: root, revision, prefix: '', files }, target)
    );
    // This local dependency junction is a verifier aid, never a release artifact.
    symlinkSync(dependencyRoot, join(target, 'node_modules'), 'junction');
    dependencyLinks.push(join(target, 'node_modules'));
    const manifestPath = join(target, 'indigo-source-manifest.json');
    writeFileSync(
      join(target, 'profile-verification.json'),
      JSON.stringify(
        {
          formatVersion: 1,
          kind: 'source-verification-only',
          revision,
          workingTree: true,
          profile: plan,
          sourceManifestSha256: createHash('sha256')
            .update(readFileSync(manifestPath))
            .digest('hex'),
        },
        null,
        2
      )
    );
    console.log('Checking isolated source profile: ' + plan.name);
    await run(
      process.execPath,
      ['--no-install', 'run', join(target, 'scripts/sync-modules.ts')],
      target
    );
    for (const omitted of plan.omittedModules)
      if (existsSync(join(target, 'src', omitted)))
        throw new Error('Omitted module survived isolation');
    for (const omitted of plan.omittedProjectFiles)
      if (existsSync(join(target, omitted)))
        throw new Error('Omitted project file survived isolation');
    await run(
      'node',
      // Clean profile checks cannot use incremental state. Keep NODE_OPTIONS
      // excluded from the child environment and size only this compiler.
      [
        '--max-old-space-size=8192',
        tsc,
        '--noEmit',
        '--incremental',
        'false',
        '--pretty',
        'false',
      ],
      target
    );
    for (const entryArgs of entries.checks)
      await run(
        process.execPath,
        [
          '--no-install',
          'run',
          join(target, 'scripts/verify-runtime-entry.ts'),
          '--run',
          ...entryArgs,
        ],
        target
      );
    if (databaseVerification) await verifyModuleDatabase(target);
    console.log(
      JSON.stringify({
        profile: plan.name,
        physicalIsolation: true,
        typecheck: true,
        sourceFiles: files.length,
        ...(communityVerification ? { community: true } : {}),
      })
    );
  }
  successful = true;
} finally {
  const actual = realpathSync(temporary),
    parent = realpathSync(tmpdir());
  if (
    actual !== resolve(temporary) ||
    !actual.startsWith(parent + sep + 'indigo-source-profile-') ||
    lstatSync(temporary).isSymbolicLink()
  )
    throw new Error('Unexpected verification cleanup path');
  if (successful) {
    for (const link of dependencyLinks) {
      if (
        !link.startsWith(actual + sep) ||
        !lstatSync(link).isSymbolicLink() ||
        realpathSync(link) !== dependencyRoot
      )
        throw new Error('Unexpected verification dependency link');
      unlinkSync(link);
    }
    rmSync(actual, { recursive: true, force: false });
  } else {
    // A timeout does not prove that descendants stopped writing. Retain only this owned fixture for reconciliation.
    console.error(
      'Failed source profile retained for process/cleanup reconciliation: ' +
        actual
    );
  }
}
