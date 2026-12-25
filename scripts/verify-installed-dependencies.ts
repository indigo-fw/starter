import { captureInstalledDependencySnapshot } from './indigo/installed-dependency-snapshot';
import { isAbsolute } from 'node:path';

export function parseInstalledDependencyArgs(argv: string[]): {
  mode: 'runtime' | 'build';
  projectRoot: string | undefined;
  dependencyRoot: string | undefined;
} | null {
  if (argv.length === 1 && argv[0] === '--help') return null;
  if (argv.length > 3) throw new Error('Too many dependency audit arguments');
  const values = new Map<string, string>();
  for (const argument of argv) {
    const match = /^--(mode|project|dependencies)=(.+)$/.exec(argument);
    const name = match?.[1],
      value = match?.[2];
    if (!name || !value || value.length > 4096 || values.has(name))
      throw new Error('Invalid or duplicate dependency audit argument');
    values.set(name, value);
  }
  const mode = values.get('mode') ?? 'runtime';
  if (mode !== 'runtime' && mode !== 'build')
    throw new Error('Dependency mode must be runtime or build');
  const projectRoot = values.get('project'),
    dependencyRoot = values.get('dependencies');
  if (
    (projectRoot && !isAbsolute(projectRoot)) ||
    (dependencyRoot && !isAbsolute(dependencyRoot))
  )
    throw new Error('Dependency audit paths must be absolute');
  return { mode, projectRoot, dependencyRoot };
}
async function main() {
  const input = parseInstalledDependencyArgs(process.argv.slice(2));
  if (!input) {
    process.stdout.write(
      'Read-only installed dependency audit. No installs, application execution, database access, copies or deployment.\n\nUsage: bun --no-install run scripts/verify-installed-dependencies.ts [--mode=runtime|build] [--project=ABSOLUTE_APP] [--dependencies=ABSOLUTE_NODE_MODULES]\n'
    );
    return;
  }
  const { manifest } = captureInstalledDependencySnapshot({
    ...input,
    projectRoot: input.projectRoot ?? process.cwd(),
  });
  process.stdout.write(
    JSON.stringify({
      kind: manifest.kind,
      mode: manifest.mode,
      projectManifestSha256: manifest.projectManifestSha256,
      digest: manifest.digest,
      packages: manifest.packages.length,
      files: manifest.files.length,
      bytes: manifest.bytes,
      missingOptional: manifest.edges.filter((edge) => edge.to === null).length,
      applicationExecuted: false,
      copied: false,
      lockResolutionVerified: false,
      deployableArtifact: false,
    }) + '\n'
  );
}
if (import.meta.main)
  main().catch((error) => {
    process.stderr.write(
      (error instanceof Error
        ? error.message.slice(0, 1024)
        : 'Installed dependency audit failed') + '\n'
    );
    process.exitCode = 1;
  });
