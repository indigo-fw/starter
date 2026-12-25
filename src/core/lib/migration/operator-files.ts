import { TRPCError } from '@trpc/server';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';

function unavailable(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Operator evidence requires a canonical Git-ignored workspace',
  });
}
type PathMode = 'existing' | 'absent';
type PathOptions = { rootWorkspaceOnly?: boolean };

function checkPathOptions(mode: PathMode, options: PathOptions) {
  z.enum(['existing', 'absent']).parse(mode);
  z.object({ rootWorkspaceOnly: z.boolean().optional() })
    .strict()
    .parse(options);
}

function gitCheckOptions(repository: string) {
  return {
    cwd: repository,
    windowsHide: true,
    timeout: 10000,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_INDEX_FILE: undefined,
    },
  };
}

function inspectPath(input: string, mode: PathMode, options: PathOptions) {
  const file = z.string().min(1).max(4096).parse(input);
  if (
    !isAbsolute(file) ||
    resolve(file) !== file ||
    !file.split(sep).includes('.agent-tmp')
  )
    unavailable();
  if (mode === 'existing') {
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || realpathSync(file) !== file)
      unavailable();
  } else if (existsSync(file)) unavailable();
  let cursor = dirname(file),
    repository: string | undefined;
  for (;;) {
    const info = lstatSync(cursor);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      realpathSync(cursor) !== cursor
    )
      unavailable();
    const marker = join(cursor, '.git');
    if (!repository && existsSync(marker)) {
      const git = lstatSync(marker);
      if (
        git.isSymbolicLink() ||
        realpathSync(marker) !== marker ||
        (!git.isDirectory() && !git.isFile()) ||
        (git.isFile() && git.size > 65536)
      )
        unavailable();
      repository = cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!repository) unavailable();
  if (
    options.rootWorkspaceOnly &&
    !file.startsWith(join(repository, '.agent-tmp') + sep)
  )
    unavailable();
  return { file, repository };
}

/** Check file privacy only. Never opens evidence bytes, creates a repository or grants database authority. */
export function requireIgnoredOperatorPaths(
  inputs: readonly string[],
  mode: PathMode,
  options: PathOptions = {}
): string[] {
  try {
    checkPathOptions(mode, options);
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 64)
      unavailable();
    const paths = Array.from(inputs, (input) =>
      inspectPath(input, mode, options)
    );
    const byRepository = new Map<string, Set<string>>();
    for (const { file, repository } of paths) {
      const files = byRepository.get(repository) ?? new Set<string>();
      files.add(file);
      byRepository.set(repository, files);
    }
    for (const [repository, files] of byRepository) {
      // Windows Git cannot start inside a long backup path. Check every path from its nearest repository.
      const input = Buffer.from([...files].join('\0') + '\0');
      const ignored = execFileSync('git', ['check-ignore', '-z', '--stdin'], {
        ...gitCheckOptions(repository),
        stdio: ['pipe', 'pipe', 'ignore'],
        input,
        maxBuffer: 1024 * 1024,
      });
      // A successful exit only means Git ignored at least one path.
      if (!ignored.equals(input)) unavailable();
    }
    return paths.map(({ file }) => file);
  } catch {
    return unavailable();
  }
}

/** Keep the single-file command stable for detached callers with an exact subprocess allowlist. */
export function requireIgnoredOperatorPath(
  input: string,
  mode: PathMode,
  options: PathOptions = {}
): string {
  try {
    checkPathOptions(mode, options);
    const { file, repository } = inspectPath(input, mode, options);
    execFileSync('git', ['check-ignore', '--quiet', '--', file], {
      ...gitCheckOptions(repository),
      stdio: 'ignore',
    });
    return file;
  } catch {
    return unavailable();
  }
}
