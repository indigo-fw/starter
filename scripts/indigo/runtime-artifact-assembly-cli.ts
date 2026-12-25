import {
  captureRuntimeArtifactAssembly,
  materializeRuntimeArtifactAssembly,
  runtimeArtifactAssemblyManifest,
} from './runtime-artifact-assembly';
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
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
import { z } from 'zod';

const usage =
  'Usage: bun scripts/assemble-runtime-artifact.ts --run --source DIR --target NEW_DIR --policy JSON --files JSON --receipt NEW_JSON (copy/audit only, no build, runtime or deployment)';
function within(root: string, path: string) {
  const rel = relative(root, path);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
  );
}
export function runRuntimeArtifactAssemblyCli(
  argv: readonly string[],
  print: (text: string) => void
): void {
  if (argv.length === 1 && argv[0] === '--help') {
    print(usage);
    return;
  }
  if (argv[0] !== '--run' || argv.length !== 11) throw new Error(usage);
  const values = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index],
      value = argv[index + 1];
    if (
      !key ||
      !['--source', '--target', '--policy', '--files', '--receipt'].includes(
        key
      ) ||
      !value ||
      value.startsWith('--') ||
      value.length > 4096 ||
      values.has(key)
    )
      throw new Error(usage);
    values.set(key, value);
  }
  // Five value pairs plus the explicit mutation opt-in.
  if (values.size !== 5) throw new Error(usage);
  const required = (key: string) => {
    const value = values.get(key);
    if (!value) throw new Error(usage);
    return value;
  };
  const source = resolve(required('--source'));
  if (realpathSync(source) !== source || lstatSync(source).isSymbolicLink())
    throw new Error('Assembly source must be canonical and unredirected');
  const fresh = (path: string) => {
    const absolute = resolve(path),
      parent = dirname(absolute);
    if (
      realpathSync(parent) !== parent ||
      lstatSync(parent).isSymbolicLink() ||
      !lstatSync(parent).isDirectory()
    )
      throw new Error('Assembly output parent must be canonical');
    const result = join(parent, basename(absolute));
    if (existsSync(result)) throw new Error('Assembly output already exists');
    return result;
  };
  const target = fresh(required('--target')),
    receipt = fresh(required('--receipt'));
  if (
    within(source, target) ||
    within(target, source) ||
    within(source, receipt) ||
    within(target, receipt) ||
    within(receipt, target)
  )
    throw new Error(
      'Assembly inputs and sidecar must stay outside the new artifact'
    );
  const json = (path: string): unknown => {
    const absolute = resolve(path),
      stat = lstatSync(absolute);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > 32 * 1024 * 1024 ||
      realpathSync(absolute) !== absolute ||
      within(source, absolute) ||
      within(target, absolute)
    )
      throw new Error(
        'Assembly requires bounded external regular JSON sidecars'
      );
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(absolute))
    );
  };
  const policy = json(required('--policy'));
  const files = z
    .array(z.string().min(1).max(2048))
    .min(1)
    .max(100000)
    .parse(json(required('--files')));
  const plan = captureRuntimeArtifactAssembly({
    sourceDirectory: source,
    policy,
    files,
  });
  const inputs = runtimeArtifactAssemblyManifest(plan),
    artifact = materializeRuntimeArtifactAssembly(plan, target);
  if (
    realpathSync(dirname(receipt)) !== dirname(receipt) ||
    lstatSync(dirname(receipt)).isSymbolicLink()
  )
    throw new Error('Assembly receipt parent changed');
  writeFileSync(
    receipt,
    JSON.stringify(
      {
        formatVersion: 1,
        kind: 'runtime-artifact-assembly',
        inputs,
        artifact,
        runtimeStarted: false,
        deployableArtifact: false,
      },
      null,
      2
    ) + '\n',
    { flag: 'wx' }
  );
  print(
    JSON.stringify({
      files: artifact.files.length,
      bytes: artifact.files.reduce((sum, file) => sum + file.bytes, 0),
      digest: artifact.digest,
      staticArtifactVerified: true,
      runtimeStarted: false,
      deployableArtifact: false,
    })
  );
}
