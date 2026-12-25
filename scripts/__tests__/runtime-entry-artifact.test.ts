// @vitest-environment node
import type { ResolvedSourceProfile } from '../indigo/module-profile';
import { MAX_RUNTIME_ENTRY_OUTPUTS } from '../indigo/runtime-entry';
import {
  parseRuntimeEntryOutputOption,
  profileEntryChecks,
} from '../indigo/runtime-entry-artifact';
import {
  type RuntimeEntryArtifact,
  captureRuntimeEntryArtifact,
  materializeRuntimeEntryArtifact,
  runtimeEntryArtifactReceipt,
} from '../indigo/runtime-entry-artifact';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const roots: string[] = [],
  links: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const link of links.splice(0)) unlinkSync(link);
  for (const root of roots.splice(0)) {
    if (
      dirname(realpathSync(root)) !== realpathSync(tmpdir()) ||
      !basename(root).startsWith('indigo-runtime-entry-artifact-') ||
      lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unsafe compiled entry fixture cleanup');
    rmSync(root, { recursive: true });
  }
});
const profile: ResolvedSourceProfile = {
  name: 'free',
  modules: ['core-base'],
  omittedModules: ['core-chat'],
  omittedProjectFiles: [],
};
function fixture() {
  const parent = realpathSync(
    mkdtempSync(join(realpathSync(tmpdir()), 'indigo-runtime-entry-artifact-'))
  );
  roots.push(parent);
  const root = join(parent, 'source'),
    target = join(parent, 'compiled');
  mkdirSync(root);
  const source = 'export const value=1;\n';
  writeFileSync(join(root, 'server.ts'), source);
  writeFileSync(join(root, 'tsconfig.json'), '{}');
  writeFileSync(join(root, 'package.json'), '{"dependencies":{}}');
  const bytes = Uint8Array.from(Buffer.from('export const value=1;\n'));
  const build = async () => ({
    success: true,
    logs: [],
    metafile: {
      inputs: {
        'server.ts': { bytes: Buffer.byteLength(source), imports: [] },
      },
      outputs: {
        'server.js': {
          bytes: bytes.length,
          imports: [],
          inputs: { 'server.ts': { bytesInOutput: bytes.length } },
          entryPoint: 'server.ts',
        },
      },
    },
    outputs: [
      { path: join(root, 'server.js'), arrayBuffer: async () => bytes.buffer },
    ],
  });
  return { parent, root, target, bytes, build };
}
it('materializes exactly verified bytes without executing code or copying the source tree', async () => {
  const f = fixture(),
    proof = await captureRuntimeEntryArtifact({ ...f, profile }),
    receipt = materializeRuntimeEntryArtifact(proof, f.target);
  expect(readFileSync(join(f.target, 'server.js'), 'utf8')).toBe(
    'export const value=1;\n'
  );
  expect(existsSync(join(f.target, 'server.ts'))).toBe(false);
  expect(existsSync(join(f.target, '.runtime-artifact-incomplete'))).toBe(
    false
  );
  expect(receipt).toMatchObject({
    kind: 'verified-runtime-entry-files',
    runtimeStarted: false,
    dependencyClosureVerified: false,
    deployableArtifact: false,
  });
});
it('retains independent output bytes and does not expose mutable proof metadata', async () => {
  const f = fixture(),
    proof = await captureRuntimeEntryArtifact({ ...f, profile });
  f.bytes.fill(0);
  const receipt = runtimeEntryArtifactReceipt(proof);
  receipt.compilation.outputs.length = 0;
  receipt.files.length = 0;
  expect(runtimeEntryArtifactReceipt(proof).files).toHaveLength(1);
  materializeRuntimeEntryArtifact(proof, f.target);
  expect(readFileSync(join(f.target, 'server.js'), 'utf8')).toContain(
    'value=1'
  );
});
it('rejects forged proofs and never overwrites or writes into source', async () => {
  const f = fixture(),
    proof = await captureRuntimeEntryArtifact({ ...f, profile });
  expect(() =>
    materializeRuntimeEntryArtifact({} as RuntimeEntryArtifact, f.target)
  ).toThrow(/Unverified/);
  expect(() =>
    materializeRuntimeEntryArtifact(proof, join(f.root, 'output'))
  ).toThrow(/overlap/);
  mkdirSync(f.target);
  writeFileSync(join(f.target, 'owner.txt'), 'owner');
  expect(() => materializeRuntimeEntryArtifact(proof, f.target)).toThrow(
    /already exists/
  );
  expect(readFileSync(join(f.target, 'owner.txt'), 'utf8')).toBe('owner');
});
it('retains the verifier rejection of unknown emitted dependencies', async () => {
  const f = fixture(),
    bad = Buffer.from('import "undeclared-provider";');
  const build = async () => {
    const value = await f.build();
    return {
      ...value,
      outputs: [
        {
          path: join(f.root, 'server.js'),
          arrayBuffer: async () => Uint8Array.from(bad).buffer,
        },
      ],
      metafile: {
        ...value.metafile,
        outputs: {
          'server.js': {
            ...value.metafile.outputs['server.js'],
            bytes: bad.length,
          },
        },
      },
    };
  };
  await expect(
    captureRuntimeEntryArtifact({ ...f, profile, build })
  ).rejects.toThrow(/Undeclared runtime dependency/);
  expect(existsSync(f.target)).toBe(false);
});
it('refuses physically surviving omitted modules before compilation', async () => {
  const f = fixture();
  mkdirSync(join(f.root, 'src/core-chat'), { recursive: true });
  await expect(captureRuntimeEntryArtifact({ ...f, profile })).rejects.toThrow(
    /Omitted module survived/
  );
});
it('refuses redirected output parents without writing through them', async () => {
  const f = fixture(),
    proof = await captureRuntimeEntryArtifact({ ...f, profile }),
    external = join(f.parent, 'external');
  mkdirSync(external);
  const alias = join(f.parent, 'alias');
  symlinkSync(external, alias, 'junction');
  links.push(alias);
  expect(() =>
    materializeRuntimeEntryArtifact(proof, join(alias, 'compiled'))
  ).toThrow(/canonical/);
  expect(existsSync(join(external, 'compiled'))).toBe(false);
});
it('preserves the captured compile result after the original synthetic source is removed', async () => {
  const f = fixture(),
    proof = await captureRuntimeEntryArtifact({ ...f, profile });
  if (realpathSync(f.root) !== f.root || lstatSync(f.root).isSymbolicLink())
    throw new Error('Unsafe synthetic source');
  rmSync(f.root, { recursive: true });
  expect(materializeRuntimeEntryArtifact(proof, f.target).files).toHaveLength(
    1
  );
});

it('refuses excessive compiler output inventories before retaining payloads', async () => {
  const f = fixture();
  const build = async () => {
    const value = await f.build();
    return {
      ...value,
      outputs: Array.from(
        { length: MAX_RUNTIME_ENTRY_OUTPUTS + 1 },
        () => value.outputs[0]
      ).filter(
        (output): output is NonNullable<typeof output> => output !== undefined
      ),
    };
  };
  await expect(
    captureRuntimeEntryArtifact({ ...f, profile, build })
  ).rejects.toThrow(/output limit/);
  expect(existsSync(f.target)).toBe(false);
});

it('retains profile parsing defaults and requires an explicit single-profile output', () => {
  expect(
    parseRuntimeEntryOutputOption(['--source-dir', 'migration'], 'free', true)
  ).toEqual({ args: ['--source-dir', 'migration'], output: undefined });
  const output = join(fixture().parent, 'output');
  expect(
    parseRuntimeEntryOutputOption(
      ['--runtime-output', output, '--source-dir', 'migration'],
      'free',
      true
    )
  ).toEqual({ args: ['--source-dir', 'migration'], output });
  expect(() =>
    parseRuntimeEntryOutputOption(['--runtime-output', output], '--all', true)
  ).toThrow(/one profile/);
  expect(() =>
    parseRuntimeEntryOutputOption(['--runtime-output', output], 'free', false)
  ).toThrow(/runtime-entry/);
  expect(() =>
    parseRuntimeEntryOutputOption(
      ['--runtime-output', 'relative'],
      'free',
      true
    )
  ).toThrow(/absolute/);
  expect(() =>
    parseRuntimeEntryOutputOption(
      ['--runtime-output', output, '--runtime-output', output],
      'free',
      true
    )
  ).toThrow();
});

it('always preserves lazy chunks when retaining files even if the caller requests compile-only mode', async () => {
  const f = fixture();
  let split: boolean | undefined;
  const proof = await captureRuntimeEntryArtifact({
    ...f,
    profile,
    splitChunks: false,
    build: async (config) => {
      split = config.splitting;
      return f.build();
    },
  });
  expect(split).toBe(true);
  expect(runtimeEntryArtifactReceipt(proof).compilation.splitChunks).toBe(true);
});

it('retains the independent 128 MiB payload bound when more chunks are supported', async () => {
  const f = fixture();
  const build = async () => {
    const result = await f.build();
    return {
      ...result,
      outputs: [
        {
          path: join(f.root, 'server.js'),
          arrayBuffer: async () => new ArrayBuffer(128 * 1024 * 1024 + 1),
        },
      ],
    };
  };
  await expect(
    captureRuntimeEntryArtifact({ ...f, profile, build })
  ).rejects.toThrow(/output byte limit exceeded/);
  expect(existsSync(f.target)).toBe(false);
});

it('never materializes a separately verified unused empty compiler facade', async () => {
  vi.stubGlobal('Bun', { version: '1.4.4' });
  const f = fixture(),
    source = 'export const value=1;';
  writeFileSync(join(f.root, 'orphan.ts'), source);
  const code = Buffer.from('import {value} from "./server.js";export {value};');
  const proof = await captureRuntimeEntryArtifact({
    ...f,
    profile,
    build: async () => {
      const base = await f.build();
      return {
        ...base,
        metafile: {
          ...base.metafile,
          inputs: {
            ...base.metafile.inputs,
            'orphan.ts': { bytes: Buffer.byteLength(source), imports: [] },
          },
          outputs: {
            ...base.metafile.outputs,
            'orphan.js': {
              bytes: code.length,
              imports: [{ path: './server.js' }],
              inputs: {},
              entryPoint: 'orphan.ts',
            },
          },
        },
        outputs: [
          ...base.outputs,
          {
            path: join(f.root, 'orphan.js'),
            arrayBuffer: async () => Uint8Array.from(code).buffer,
          },
        ],
      };
    },
  });
  const receipt = materializeRuntimeEntryArtifact(proof, f.target);
  expect(receipt.files.map((file) => file.path)).toEqual(['server.js']);
  expect(
    receipt.compilation.discardedCompilerFacades.map((file) => file.path)
  ).toEqual(['orphan.js']);
  expect(existsSync(join(f.target, 'orphan.js'))).toBe(false);
  expect(existsSync(join(f.target, 'server.js'))).toBe(true);
});

it('compiles either or both reviewed entries from one profile with separate output destinations', () => {
  const app = join(tmpdir(), 'app'),
    op = join(tmpdir(), 'operator');
  expect(profileEntryChecks([], 'installed').checks).toEqual([]);
  expect(profileEntryChecks(['--migration-entry'], '--all').checks).toEqual([
    ['--entry', 'migration'],
  ]);
  expect(
    profileEntryChecks(['--runtime-entry', '--migration-entry'], 'free').checks
  ).toEqual([[], ['--entry', 'migration']]);
  expect(
    profileEntryChecks(
      [
        '--source-dir',
        'migration',
        '--migration-output',
        op,
        '--runtime-entry',
        '--migration-entry',
        '--runtime-output',
        app,
      ],
      'installed'
    )
  ).toEqual({
    args: ['--source-dir', 'migration'],
    checks: [
      ['--output', app],
      ['--entry', 'migration', '--output', op],
    ],
  });
});
it('refuses ambiguous or overlapping operator retention before compiling', () => {
  const output = join(tmpdir(), 'emit');
  const op = ['--migration-entry', '--migration-output'];
  for (const args of [
    ['--migration-output', output],
    ['--migration-entry', '--migration-entry'],
    ['--runtime-entry', '--runtime-entry'],
    op,
    [...op, 'relative'],
    [...op, output, '--migration-output', output],
    ...[output, join(output, 'nested'), dirname(output)].map((path) => [
      ...op,
      path,
      '--runtime-entry',
      '--runtime-output',
      output,
    ]),
  ])
    expect(() => profileEntryChecks(args, 'installed')).toThrow();
  expect(() => profileEntryChecks([...op, output], '--all')).toThrow();
});
