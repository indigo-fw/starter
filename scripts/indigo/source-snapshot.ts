import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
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
} from 'node:path';

const MAX_BYTES = 128 * 1024 * 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MANIFEST = 'indigo-source-manifest.json';
const INCOMPLETE = '.indigo-source-incomplete';

export interface SnapshotFile {
  path: string;
  executable: boolean;
  content: Buffer;
}

export interface SourceSnapshot {
  sourceRoot: string;
  revision: string;
  prefix: string;
  files: SnapshotFile[];
}

export interface SnapshotPlan {
  snapshot: SourceSnapshot;
  target: string;
  manifest: {
    formatVersion: 1;
    revision: string;
    prefix: string;
    sourceRoot: string;
    digest: string;
    files: {
      path: string;
      sha256: string;
      bytes: number;
      executable: boolean;
    }[];
  };
}

function hash(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Module-owned email templates live at the project root, alongside src. */
export function isModuleMailPath(path: string) {
  return /^emails\/[a-z]{2}\/[a-z0-9][a-z0-9_-]*\.html$/.test(path);
}

export function assertSnapshotPath(path: string): void {
  const parts = path.split('/');
  if (
    !path ||
    isAbsolute(path) ||
    /[\\:\x00-\x1f<>"|?*]/.test(path) ||
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        /[. ]$/.test(part) ||
        /^\.git$/i.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
    )
  ) {
    throw new Error(`Unsafe snapshot path: ${path}`);
  }
  if (
    parts.some(
      (part) =>
        part.toLowerCase() === '.volume.json' ||
        /^\.(?:volume|revocation|publication)-stage-/i.test(part)
    )
  )
    throw new Error('Private publication volume cannot be exported: ' + path);
  const name = basename(path).toLowerCase();
  if (
    (name.startsWith('.env') && !name.endsWith('.example')) ||
    /\.(pem|key|p12|pfx)$/.test(name) ||
    name === 'id_rsa' ||
    name === 'id_ed25519' ||
    name === 'settings.local.json' ||
    name === '.mcp.json.local' ||
    name === MANIFEST ||
    name === INCOMPLETE
  ) {
    throw new Error(
      `Local secret or reserved path cannot be exported: ${path}`
    );
  }
}

function git(source: string, args: string[], input?: string): Buffer {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('GIT_')) delete env[key];
  }
  return execFileSync(
    'git',
    [
      '--no-replace-objects',
      '-c',
      `safe.directory=${source.replaceAll('\\', '/')}`,
      '-C',
      source,
      ...args,
    ],
    {
      env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
      input,
      maxBuffer: MAX_BYTES + 8 * 1024 * 1024,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
}

/** Reads committed blobs only; never imports source code or checks files out. */
export function readPinnedSnapshot(
  source: string,
  revision: string,
  prefix = ''
): SourceSnapshot {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) {
    throw new Error(
      'Use a complete lowercase commit hash, not a branch, tag or abbreviation.'
    );
  }
  if (prefix) assertSnapshotPath(prefix);
  const sourceRoot = realpathSync(resolve(source));
  const gitRoot = realpathSync(
    git(sourceRoot, ['rev-parse', '--show-toplevel']).toString('utf8').trim()
  );
  if (sourceRoot !== gitRoot)
    throw new Error('Source must be the repository root.');
  const commit = git(sourceRoot, [
    'rev-parse',
    '--verify',
    `${revision}^{commit}`,
  ])
    .toString('utf8')
    .trim();
  if (commit !== revision)
    throw new Error('Revision must identify a commit directly.');
  const listing = git(sourceRoot, [
    'ls-tree',
    '-r',
    '-l',
    '-z',
    '--full-tree',
    revision,
    ...(prefix ? ['--', `${prefix}/`] : []),
  ]);
  let bytes = 0;
  const entries = listing
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const match = /^(100644|100755) blob ([a-f0-9]+)\s+(\d+)\t(.+)$/.exec(
        line
      );
      if (!match)
        throw new Error(
          'Snapshot contains an unsupported entry (symlink, submodule or invalid path).'
        );
      const [, mode, oid, sizeText, sourcePath] = match;
      if (!mode || !oid || !sizeText || !sourcePath)
        throw new Error('Invalid Git tree entry.');
      if (prefix && !sourcePath.startsWith(`${prefix}/`))
        throw new Error('Entry escaped source prefix.');
      const path = prefix ? sourcePath.slice(prefix.length + 1) : sourcePath;
      assertSnapshotPath(path);
      const size = Number(sizeText);
      bytes += size;
      if (
        !Number.isSafeInteger(size) ||
        size > MAX_FILE_BYTES ||
        bytes > MAX_BYTES
      ) {
        throw new Error(
          'Source exceeds bounded snapshot size; review assets separately.'
        );
      }
      return { path, oid, size, executable: mode === '100755' };
    });
  if (!entries.length || entries.length > 20_000)
    throw new Error('Source must contain between 1 and 20000 files.');
  if (
    !prefix &&
    entries.some(
      ({ path }) =>
        path === 'scripts/sync-starter.ts' || path === 'AGENTS.dev.md'
    )
  ) {
    throw new Error(
      'Do not export the private framework wholesale. Use a reviewed starter or an explicit module prefix.'
    );
  }
  const objects = git(
    sourceRoot,
    ['cat-file', '--batch'],
    `${entries.map(({ oid }) => oid).join('\n')}\n`
  );
  let offset = 0;
  const files = entries.map((entry): SnapshotFile => {
    const end = objects.indexOf(10, offset);
    if (end < offset) throw new Error('Incomplete Git object response.');
    const header = objects.subarray(offset, end).toString('ascii');
    if (header !== `${entry.oid} blob ${entry.size}`)
      throw new Error('Git object metadata mismatch.');
    const start = end + 1;
    const next = start + entry.size;
    if (objects[next] !== 10) throw new Error('Incomplete Git blob.');
    const content = Buffer.from(objects.subarray(start, next));
    offset = next + 1;
    if (
      content
        .subarray(0, 80)
        .toString('utf8')
        .startsWith('version https://git-lfs.github.com/spec/v1')
    ) {
      throw new Error(
        `Unresolved Git LFS pointer: ${entry.path}. Materialize verified assets in a separate reviewed step.`
      );
    }
    return { path: entry.path, executable: entry.executable, content };
  });
  if (offset !== objects.length)
    throw new Error('Unexpected trailing Git object data.');
  return { sourceRoot, revision, prefix, files };
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === '' ||
    (!isAbsolute(rel) &&
      rel !== '..' &&
      !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
  );
}

function assertNoSymlinkAncestors(path: string): void {
  let current = resolve(path);
  while (true) {
    if (basename(current).toLowerCase() === '.git') {
      throw new Error('Snapshot destination must not be inside Git metadata.');
    }
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new Error(
        `Snapshot target must not traverse a symlink: ${current}`
      );
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/** Planning performs no writes. Existing targets are never merged or overwritten. */
export function planSnapshot(
  snapshot: SourceSnapshot,
  destination: string
): SnapshotPlan {
  const target = resolve(destination);
  assertNoSymlinkAncestors(target);
  if (
    contains(snapshot.sourceRoot, target) ||
    contains(target, snapshot.sourceRoot)
  ) {
    throw new Error('Source and destination must not overlap.');
  }
  if (existsSync(target))
    throw new Error(
      'Destination already exists; choose a new snapshot directory.'
    );
  if (
    !existsSync(dirname(target)) ||
    !lstatSync(dirname(target)).isDirectory()
  ) {
    throw new Error('Destination parent must already exist.');
  }
  if (!snapshot.files.length)
    throw new Error('Cannot prepare an empty snapshot.');
  const paths = new Set<string>();
  const files = snapshot.files
    .map((file) => {
      assertSnapshotPath(file.path);
      const portable = file.path.toLowerCase();
      if (paths.has(portable))
        throw new Error(`Case-insensitive path collision: ${file.path}`);
      paths.add(portable);
      return {
        path: file.path,
        sha256: hash(file.content),
        bytes: file.content.length,
        executable: file.executable,
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of files) {
    const parts = file.path.toLowerCase().split('/');
    parts.pop();
    while (parts.length) {
      if (paths.has(parts.join('/')))
        throw new Error(`File/directory conflict: ${file.path}`);
      parts.pop();
    }
  }
  return {
    snapshot,
    target,
    manifest: {
      formatVersion: 1,
      revision: snapshot.revision,
      prefix: snapshot.prefix,
      sourceRoot: snapshot.sourceRoot,
      digest: hash(JSON.stringify(files)),
      files,
    },
  };
}

export function materializeSnapshot(plan: SnapshotPlan): void {
  const fresh = planSnapshot(plan.snapshot, plan.target);
  if (JSON.stringify(fresh.manifest) !== JSON.stringify(plan.manifest)) {
    throw new Error('Source changed after planning; generate a new plan.');
  }
  // Exclusive creation also rejects a destination created after the planning check.
  mkdirSync(plan.target);
  writeFileSync(
    join(plan.target, INCOMPLETE),
    'Preparation incomplete; do not consume this directory.\n',
    { flag: 'wx' }
  );
  for (const file of plan.snapshot.files) {
    const path = join(plan.target, file.path);
    assertNoSymlinkAncestors(path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content, {
      flag: 'wx',
      mode: file.executable ? 0o755 : 0o644,
    });
    if (hash(readFileSync(path)) !== hash(file.content))
      throw new Error(`Written file verification failed: ${file.path}`);
  }
  writeFileSync(
    join(plan.target, MANIFEST),
    `${JSON.stringify(plan.manifest, null, 2)}\n`,
    { flag: 'wx' }
  );
  unlinkSync(join(plan.target, INCOMPLETE));
}
