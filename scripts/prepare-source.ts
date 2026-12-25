import {
  materializeSnapshot,
  planSnapshot,
  readPinnedSnapshot,
} from './indigo/source-snapshot';

const HELP = `Prepare pinned local source without executing it.

bun run indigo:prepare --source <local-repo> --revision <full-commit> --target <new-directory> [--prefix <directory>] [--apply]

Default: read-only plan. --apply writes a new snapshot plus its manifest.
The destination parent must exist. Existing destinations are never overwritten.
No fetch, checkout, commits, dependency installation, project merge or migrations.
Use a reviewed starter repository, or an explicit module prefix in framework source.
Only committed blobs are included; dirty/untracked changes are not exported.
Snapshots may contain paid modules; this command does not authorize distribution.
`;

function main(): void {
  const args = process.argv.slice(2);
  if (!args.length || (args.length === 1 && args[0] === '--help')) {
    console.log(HELP);
    return;
  }
  const options = new Map<string, string>();
  let apply = false;
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (key === '--apply' && !apply) {
      apply = true;
      continue;
    }
    if (
      !key ||
      !['--source', '--revision', '--target', '--prefix'].includes(key) ||
      options.has(key)
    ) {
      throw new Error(`Unknown or repeated option: ${key ?? '(missing)'}`);
    }
    const value = args[++index];
    if (!value || value.startsWith('--'))
      throw new Error(`Missing value for ${key}`);
    options.set(key, value);
  }
  const source = options.get('--source');
  const revision = options.get('--revision');
  const target = options.get('--target');
  if (!source || !revision || !target) throw new Error(HELP);
  const snapshot = readPinnedSnapshot(
    source,
    revision,
    options.get('--prefix')
  );
  const plan = planSnapshot(snapshot, target);
  if (apply) materializeSnapshot(plan);
  console.log(
    JSON.stringify(
      {
        status: apply ? 'prepared' : 'plan-only',
        source: snapshot.sourceRoot,
        revision: snapshot.revision,
        prefix: snapshot.prefix,
        target: plan.target,
        files: plan.manifest.files.length,
        bytes: plan.manifest.files.reduce(
          (total, file) => total + file.bytes,
          0
        ),
        digest: plan.manifest.digest,
        note: 'Source only. No code executed, dependencies installed, commits created or databases changed.',
      },
      null,
      2
    )
  );
}

try {
  main();
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
