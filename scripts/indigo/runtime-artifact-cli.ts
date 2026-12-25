/** Static inspection only: no build, install, runtime, migration or deployment. */
import {
  inspectRuntimeArtifact,
  parseRuntimeArtifactPolicy,
  verifyRuntimeArtifactManifest,
} from './runtime-artifact';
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

export function runRuntimeArtifactCli(
  argv: readonly string[],
  print: (message: string) => void
): void {
  const args = [...argv];
  if (args.length === 1 && args[0] === '--help') {
    print(
      'Usage: bun scripts/verify-runtime-artifact.ts --artifact DIR --policy JSON [--write-manifest FILE | --check-manifest FILE]'
    );
  } else {
    const values = new Map<string, string>();
    while (args.length) {
      const key = args.shift(),
        value = args.shift();
      if (
        !key ||
        ![
          '--artifact',
          '--policy',
          '--write-manifest',
          '--check-manifest',
        ].includes(key) ||
        values.has(key) ||
        !value ||
        value.startsWith('--')
      )
        throw new Error('Invalid artifact verification arguments; use --help');
      values.set(key, value);
    }
    const artifact = values.get('--artifact'),
      policyFile = values.get('--policy');
    if (
      !artifact ||
      !policyFile ||
      (values.has('--write-manifest') && values.has('--check-manifest'))
    )
      throw new Error(
        'Artifact and policy required; choose at most one manifest action'
      );
    const root = realpathSync(artifact);
    const outside = (p: string) => {
      const rel = relative(root, p);
      if (
        rel === '' ||
        (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
      )
        throw new Error(
          'Policy and manifest sidecars must stay outside the immutable artifact'
        );
    };
    const read = (p: string): unknown => {
      const s = lstatSync(p);
      if (!s.isFile() || s.isSymbolicLink() || s.size > 32 * 1024 * 1024)
        throw new Error('A bounded regular JSON file is required');
      outside(realpathSync(p));
      return JSON.parse(readFileSync(p, 'utf8'));
    };
    const policy = parseRuntimeArtifactPolicy(read(policyFile)),
      check = values.get('--check-manifest'),
      write = values.get('--write-manifest');
    const manifest = check
      ? verifyRuntimeArtifactManifest(artifact, policy, read(check))
      : inspectRuntimeArtifact(artifact, policy);
    if (write) {
      const target = join(
        realpathSync(dirname(resolve(write))),
        basename(write)
      );
      outside(target);
      if (existsSync(target)) throw new Error('Manifest output already exists');
      writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n', {
        flag: 'wx',
      });
    }
    print(
      JSON.stringify({
        profile: policy.profile,
        files: manifest.files.length,
        bytes: manifest.files.reduce((n, x) => n + x.bytes, 0),
        digest: manifest.digest,
        staticArtifactVerified: true,
        runtimeStarted: false,
      })
    );
  }
}
