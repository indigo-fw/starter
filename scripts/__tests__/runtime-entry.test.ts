// @vitest-environment node
import type { ResolvedSourceProfile } from '../indigo/module-profile';
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import {
  MAX_RUNTIME_ENTRY_OUTPUTS,
  runtimeEntrySource,
  verifyRuntimeEntry,
} from '../indigo/runtime-entry';
import { runtimeEntryReportSchema } from '../indigo/runtime-entry-report';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';

const roots: string[] = [];
const extraFiles: string[] = [];
const profile: ResolvedSourceProfile = {
  name: 'free',
  modules: ['core-base'],
  omittedModules: ['core-chat'],
  omittedProjectFiles: ['src/app/chat/page.tsx'],
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'indigo-runtime-entry-test-'));
  roots.push(root);
  writeFileSync(join(root, 'server.ts'), 'export const value = 1;\n');
  writeFileSync(join(root, 'tsconfig.json'), '{}');
  writeFileSync(join(root, 'package.json'), '{"dependencies":{}}');
  return root;
}
function put(root: string, p: string, contents: string) {
  mkdirSync(resolve(root, p, '..'), { recursive: true });
  writeFileSync(join(root, p), contents);
}
function compiler(root: string) {
  return async () => {
    const source = readFileSync(join(root, 'server.ts'));
    const bytes = Buffer.from('import "node:fs";export const value = 1;\n');
    return {
      success: true,
      logs: [],
      metafile: {
        inputs: {
          'server.ts': {
            bytes: source.length,
            imports: [{ path: 'node:fs', external: true }],
          },
        },
        outputs: {
          'server.js': {
            bytes: bytes.length,
            imports: [{ path: 'node:fs' }],
            inputs: { 'server.ts': { bytesInOutput: bytes.length } },
            entryPoint: 'server.ts',
          },
        },
      },
      outputs: [
        {
          path: join(root, 'server.js'),
          arrayBuffer: async () => Uint8Array.from(bytes).buffer,
        },
      ],
    };
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const file of extraFiles.splice(0)) rmSync(file, { force: true });
  for (const root of roots.splice(0)) {
    const resolved = realpathSync(root);
    if (
      !resolved.startsWith(
        realpathSync(tmpdir()) + sep + 'indigo-runtime-entry-test-'
      )
    )
      throw new Error('Unexpected test cleanup path');
    rmSync(root, { recursive: true, force: true });
  }
});
it('records captured inputs and in-memory outputs without producing a deployable artifact', async () => {
  const root = fixture();
  const report = await verifyRuntimeEntry({
    root,
    profile,
    build: compiler(root),
  });
  expect(report).toMatchObject({
    profile: 'free',
    runtimeStarted: false,
    deployableArtifact: false,
    dependencyClosureVerified: false,
    externalImports: ['node:fs'],
  });
  expect(report.inputs.map((x) => x.path)).toEqual(['server.ts']);
  expect(report.outputs[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(existsSync(join(root, 'server.js'))).toBe(false);
});
it('requests bounded compile-only production settings without environment inlining or unresolved project imports', async () => {
  const root = fixture();
  await verifyRuntimeEntry({
    root,
    profile,
    build: async (config) => {
      expect(config).toMatchObject({
        target: 'bun',
        packages: 'bundle',
        external: [],
        env: 'disable',
        allowUnresolved: [],
        metafile: true,
        sourcemap: 'none',
        define: { 'process.env.NODE_ENV': '"production"' },
      });
      expect(config.plugins).toHaveLength(1);
      expect(config.plugins?.[0]?.name).toBe('captured-project-runtime-inputs');
      expect(config).not.toHaveProperty('outdir');
      return compiler(root)();
    },
  });
});
it.each([
  '.env',
  '.env.example',
  '.aws/credentials',
  '.private-storage/hash',
  'uploads/file',
])('refuses private/local source %s before compiling', async (p) => {
  const root = fixture();
  put(root, p, 'synthetic');
  let called = false;
  await expect(
    verifyRuntimeEntry({
      root,
      profile,
      build: async () => {
        called = true;
        return compiler(root)();
      },
    })
  ).rejects.toThrow();
  expect(called).toBe(false);
});
it.each(['src/core-chat/implementation.ts', 'src/app/chat/page.tsx'])(
  'refuses a surviving excluded implementation %s',
  async (p) => {
    const root = fixture();
    put(root, p, 'synthetic');
    await expect(
      verifyRuntimeEntry({ root, profile, build: compiler(root) })
    ).rejects.toThrow(/Omitted/);
  }
);
it('refuses source-directory junctions', async () => {
  const root = fixture(),
    other = fixture();
  symlinkSync(other, join(root, 'linked'), 'junction');
  await expect(
    verifyRuntimeEntry({ root, profile, build: compiler(root) })
  ).rejects.toThrow(/symlink/);
});
it.each([
  'failed',
  'warning',
  'missing-metadata',
  'missing-entry',
  'missing-output-entry',
  'output-count',
  'output-size',
  'output-contributor',
  'output-collision',
  'omitted-marker',
  'outside-input',
  'package-input',
  'unknown-input',
  'input-size',
  'external-project',
])('refuses invalid compiler evidence: %s', async (mode) => {
  const root = fixture();
  await expect(
    verifyRuntimeEntry({
      root,
      profile,
      build: async () => {
        const result = await compiler(root)();
        if (mode === 'failed') result.success = false;
        if (mode === 'warning') return { ...result, logs: ['warning'] };
        if (mode === 'missing-metadata')
          return { ...result, metafile: undefined };
        if (mode === 'missing-entry')
          return { ...result, metafile: { ...result.metafile, inputs: {} } };
        if (mode === 'missing-output-entry')
          result.metafile.outputs['server.js'].entryPoint = 'other.ts';
        if (mode === 'output-count') result.outputs = [];
        if (mode === 'output-size')
          result.metafile.outputs['server.js'].bytes++;
        if (mode === 'output-contributor')
          return {
            ...result,
            metafile: {
              ...result.metafile,
              outputs: {
                'server.js': {
                  ...result.metafile.outputs['server.js'],
                  inputs: { 'uncaptured.ts': { bytesInOutput: 1 } },
                },
              },
            },
          };
        if (mode === 'output-collision')
          result.outputs[0].path = join(root, 'server.ts');
        if (mode === 'omitted-marker') {
          const bytes = Buffer.from('src/core-chat/secret.ts');
          result.metafile.outputs['server.js'].bytes = bytes.length;
          result.outputs[0].arrayBuffer = async () =>
            Uint8Array.from(bytes).buffer;
        }
        if (
          ['outside-input', 'package-input', 'unknown-input'].includes(mode)
        ) {
          const name =
            mode === 'outside-input'
              ? '../secret.ts'
              : mode === 'package-input'
                ? 'node_modules/dep/index.js'
                : 'unknown.ts';
          return {
            ...result,
            metafile: {
              ...result.metafile,
              inputs: {
                ...result.metafile.inputs,
                [name]: { bytes: 1, imports: [] },
              },
            },
          };
        }
        if (mode === 'input-size') result.metafile.inputs['server.ts'].bytes++;
        if (mode === 'external-project') {
          const bytes = Buffer.from('import "@/missing";');
          result.metafile.outputs['server.js'].bytes = bytes.length;
          result.outputs[0].arrayBuffer = async () =>
            Uint8Array.from(bytes).buffer;
          result.metafile.outputs['server.js'].imports = [
            { path: '@/missing' },
          ];
          result.metafile.inputs['server.ts'].imports = [
            { path: '@/missing', external: true },
          ];
        }
        return result;
      },
    })
  ).rejects.toThrow();
});
it('detects a source mutation during compilation', async () => {
  const root = fixture();
  await expect(
    verifyRuntimeEntry({
      root,
      profile,
      build: async () => {
        const result = await compiler(root)();
        writeFileSync(join(root, 'tsconfig.json'), '{"changed":true}');
        return result;
      },
    })
  ).rejects.toThrow(/changed during compilation/);
});
it('rejects a missing runtime entry before invoking the compiler', async () => {
  const root = fixture();
  rmSync(join(root, 'server.ts'));
  await expect(
    verifyRuntimeEntry({ root, profile, build: compiler(root) })
  ).rejects.toThrow(/required/);
});
it.each(['bad-profile', 'bad-module', 'bad-omission'])(
  'rejects invalid profile contracts: %s',
  async (mode) => {
    const root = fixture();
    const p = {
      ...profile,
      ...(mode === 'bad-profile'
        ? { name: '../x' }
        : mode === 'bad-module'
          ? { modules: ['not-a-module'] }
          : { omittedProjectFiles: ['../outside'] }),
    };
    await expect(
      verifyRuntimeEntry({ root, profile: p, build: compiler(root) })
    ).rejects.toThrow();
  }
);
function native(root: string) {
  const runner = root + '-runner.mts';
  extraFiles.push(runner);
  const moduleUrl = pathToFileURL(
    resolve('scripts/indigo/runtime-entry.ts')
  ).href;
  writeFileSync(
    runner,
    'import {verifyRuntimeEntry} from ' +
      JSON.stringify(moduleUrl) +
      ';try{const report=await verifyRuntimeEntry({root:' +
      JSON.stringify(root) +
      ',profile:' +
      JSON.stringify(profile) +
      ',build:config=>Bun.build(config)});console.log(JSON.stringify({ok:true,report}));}catch(error){console.log(JSON.stringify({ok:false,error:error instanceof Error?error.message:"failed"}));}'
  );
  const result = spawnSync(
    'bun',
    ['--no-env-file', '--no-install', 'run', runner],
    {
      cwd: root,
      encoding: 'utf8',
      env: sourceVerificationEnvironment(process.env),
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
    }
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as {
    ok: boolean;
    error?: string;
    report?: {
      inputs: { path: string }[];
      externalImports: string[];
      runtimeStarted: boolean;
    };
  };
}
it('really compiles imports through Bun without evaluating the application entry', () => {
  const root = fixture();
  put(root, 'source.ts', 'export const value=42;');
  writeFileSync(
    join(root, 'server.ts'),
    'import {writeFileSync} from "node:fs";import {value} from "./source";writeFileSync("application-executed",String(value));throw new Error("must never execute");'
  );
  const result = native(root);
  expect(result.ok, result.error).toBe(true);
  expect(result.report?.inputs.map((x) => x.path)).toEqual([
    'server.ts',
    'source.ts',
  ]);
  expect(result.report?.runtimeStarted).toBe(false);
  expect(existsSync(join(root, 'application-executed'))).toBe(false);
}, 25000);
it('real Bun refuses unresolved dynamic imports rather than claiming a complete compiled graph', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'server.ts'),
    'const target=process.argv[2]; await import(target);'
  );
  const result = native(root);
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(
    /compilation failed|diagnostics|Unresolved dynamic runtime import/
  );
}, 25000);

it('allows upload API source code while refusing actual upload data', async () => {
  const root = fixture();
  put(
    root,
    'src/app/api/uploads/route.ts',
    'export const GET = () => new Response();'
  );
  await expect(
    verifyRuntimeEntry({ root, profile, build: compiler(root) })
  ).resolves.toMatchObject({ runtimeStarted: false });
});

it('real Bun resolves project aliases and immutable local import constants into the captured graph', () => {
  const root = fixture();
  put(root, 'src/source.ts', 'export const value=1;');
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } })
  );
  writeFileSync(
    join(root, 'server.ts'),
    'const path="@/source"; const {value}=await import(path);export {value};'
  );
  const result = native(root);
  expect(result.ok, result.error).toBe(true);
  expect(result.report?.inputs.map((x) => x.path)).toEqual([
    'server.ts',
    'src/source.ts',
  ]);
}, 25000);
it('real Bun refuses a shadowing mutable dynamic specifier', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'server.ts'),
    'const target="node:fs";async function run(target:string){return import(target);}export {run,target};'
  );
  const result = native(root);
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(/compilation failed|Unresolved/);
}, 25000);

it('refuses an undeclared external runtime package', async () => {
  const root = fixture();
  await expect(
    verifyRuntimeEntry({
      root,
      profile,
      build: async () => {
        const result = await compiler(root)();
        const bytes = Buffer.from('import "undeclared-package";');
        result.metafile.outputs['server.js'].bytes = bytes.length;
        result.outputs[0].arrayBuffer = async () =>
          Uint8Array.from(bytes).buffer;
        result.metafile.inputs['server.ts'].imports = [
          { path: 'undeclared-package', external: true },
        ];
        result.metafile.outputs['server.js'].imports = [
          { path: 'undeclared-package' },
        ];
        return result;
      },
    })
  ).rejects.toThrow(/Undeclared runtime dependency/);
});
it('refuses an overlapping selected and omitted module contract', async () => {
  const root = fixture();
  await expect(
    verifyRuntimeEntry({
      root,
      profile: { ...profile, modules: ['core-chat'] },
      build: compiler(root),
    })
  ).rejects.toThrow(/Ambiguous/);
});
it('really inventories a declared external package without loading or installing it', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      dependencies: { 'synthetic-uninstalled-package': '1.0.0' },
    })
  );
  writeFileSync(
    join(root, 'server.ts'),
    'import value from "synthetic-uninstalled-package";export {value};'
  );
  const result = native(root);
  expect(result.ok, result.error).toBe(true);
  expect(result.report?.externalImports).toContain(
    'synthetic-uninstalled-package'
  );
  expect(existsSync(join(root, 'node_modules'))).toBe(false);
}, 25000);
it.each(['--help', '--run', '--unexpected'])(
  'the internal CLI stays explicit and refuses absent fixture descriptors: %s',
  (arg) => {
    const root = fixture();
    writeFileSync(
      join(root, 'server.ts'),
      'throw new Error("must not execute");'
    );
    const result = spawnSync(
      'bun',
      [
        '--no-env-file',
        '--no-install',
        'run',
        resolve('scripts/verify-runtime-entry.ts'),
        arg,
      ],
      {
        cwd: root,
        encoding: 'utf8',
        env: sourceVerificationEnvironment(process.env),
        windowsHide: true,
        timeout: 60_000,
        maxBuffer: 65536,
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(arg === '--help' ? 0 : 1);
    if (arg === '--help')
      expect(result.stdout).toContain('verify-module-profiles.ts');
    else
      expect(result.stderr).toContain(
        arg === '--run' ? 'profile-verification.json' : 'Explicit --run'
      );
    expect(result.stdout + result.stderr).not.toContain('must not execute');
  },
  25000
);

it('real Bun omits an unused alias without treating its input-only metadata as an emitted external', () => {
  const root = fixture();
  put(root, 'src/source.ts', 'export const value=42;');
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } })
  );
  writeFileSync(
    join(root, 'server.ts'),
    'import {value as _unused} from "@/source";export const result=1;'
  );
  const result = native(root);
  expect(result.ok, result.error).toBe(true);
  expect(result.report?.inputs.map((x) => x.path)).toEqual(['server.ts']);
  expect(result.report?.externalImports).not.toContain('@/source');
}, 25000);

it('really inventories external CommonJS require calls without executing the entry', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      dependencies: { 'synthetic-uninstalled-package': '1.0.0' },
    })
  );
  writeFileSync(
    join(root, 'server.ts'),
    'const value=require("synthetic-uninstalled-package");export {value};'
  );
  const result = native(root);
  expect(result.ok, result.error).toBe(true);
  expect(result.report?.externalImports).toContain(
    'synthetic-uninstalled-package'
  );
}, 25000);

function chunkCompiler(root: string, reference = './lazy.js') {
  return async () => {
    const result = await compiler(root)(),
      entry = Buffer.from(
        'export const load=()=>import(' + JSON.stringify(reference) + ');\n'
      ),
      lazy = Buffer.from('export const lazy=true;\n');
    return {
      ...result,
      metafile: {
        ...result.metafile,
        outputs: {
          'server.js': {
            bytes: entry.length,
            imports: [{ path: reference }],
            inputs: { 'server.ts': { bytesInOutput: entry.length } },
            entryPoint: 'server.ts',
          },
          'lazy.js': {
            bytes: lazy.length,
            imports: [],
            inputs: { 'server.ts': { bytesInOutput: lazy.length } },
          },
        },
      },
      outputs: [
        {
          path: join(root, 'server.js'),
          arrayBuffer: async () => Uint8Array.from(entry).buffer,
        },
        {
          path: join(root, 'lazy.js'),
          arrayBuffer: async () => Uint8Array.from(lazy).buffer,
        },
      ],
    };
  };
}
it('accepts only relative links to complete verified compiler outputs', async () => {
  const root = fixture(),
    report = await verifyRuntimeEntry({
      root,
      profile,
      build: chunkCompiler(root),
    });
  expect(report.outputImports).toEqual([
    { from: 'server.js', to: 'lazy.js', specifier: './lazy.js' },
  ]);
  expect(report.outputs.map((file) => file.path)).toEqual([
    'lazy.js',
    'server.js',
  ]);
  expect(report.externalImports).toEqual([]);
});
it.each([
  './missing.js',
  './server.ts',
  './lazy.js?query',
  './lazy.js#fragment',
  '../../outside.js',
  './LAZY.js',
])(
  'refuses emitted relative reference outside its exact compiler output graph: %s',
  async (reference) => {
    const root = fixture();
    await expect(
      verifyRuntimeEntry({
        root,
        profile,
        build: chunkCompiler(root, reference),
      })
    ).rejects.toThrow();
  }
);
it('refuses case-colliding compiler output names', async () => {
  const root = fixture(),
    build = async () => {
      const result = await chunkCompiler(root)();
      return {
        ...result,
        outputs: result.outputs.map((output, index) =>
          index === 1 ? { ...output, path: join(root, 'SERVER.js') } : output
        ),
      };
    };
  await expect(verifyRuntimeEntry({ root, profile, build })).rejects.toThrow(
    /Unexpected runtime entry output/
  );
});
it('requests split compiler output to preserve lazy dependency side effects', async () => {
  const root = fixture();
  let splitting: boolean | undefined;
  await verifyRuntimeEntry({
    root,
    profile,
    splitChunks: true,
    build: async (config) => {
      splitting = config.splitting;
      return compiler(root)();
    },
  });
  expect(splitting).toBe(true);
});

it('refuses unreachable emitted payloads rather than adding them to the artifact', async () => {
  const root = fixture();
  await expect(
    verifyRuntimeEntry({ root, profile, build: chunkCompiler(root, 'node:fs') })
  ).rejects.toThrow(/Unreachable runtime compiler output/);
});

it('accounts only for the exact Bun 1.3.8 inserted chunk-specifier byte gap', async () => {
  vi.stubGlobal('Bun', { version: '1.3.8' });
  const root = fixture();
  const build = async () => {
    const result = await chunkCompiler(root)();
    result.metafile.outputs['server.js'].bytes -=
      Buffer.byteLength('./lazy.js');
    return result;
  };
  const report = await verifyRuntimeEntry({
    root,
    profile,
    splitChunks: true,
    build,
  });
  const entry = report.outputs.find((file) => file.path === 'server.js');
  if (!entry) throw new Error('Missing fixture output');
  expect(report.compilerByteAdjustments).toEqual([
    {
      path: 'server.js',
      compiler: 'bun-1.3.8',
      metadataBytes: entry.bytes - Buffer.byteLength('./lazy.js'),
      emittedBytes: entry.bytes,
      chunkSpecifierBytes: Buffer.byteLength('./lazy.js'),
    },
  ]);
});
it.each(['1.3.7', '1.3.9'])(
  'refuses speculative byte corrections for compiler %s',
  async (version) => {
    vi.stubGlobal('Bun', { version });
    const root = fixture();
    const build = async () => {
      const result = await chunkCompiler(root)();
      result.metafile.outputs['server.js'].bytes -=
        Buffer.byteLength('./lazy.js');
      return result;
    };
    await expect(
      verifyRuntimeEntry({ root, profile, splitChunks: true, build })
    ).rejects.toThrow(/size mismatch/);
  }
);
it.each(['extra-byte', 'missing-metadata-edge'])(
  'refuses an inexact Bun split-byte correction: %s',
  async (mode) => {
    vi.stubGlobal('Bun', { version: '1.3.8' });
    const root = fixture();
    const build = async () => {
      const result = await chunkCompiler(root)();
      result.metafile.outputs['server.js'].bytes -=
        Buffer.byteLength('./lazy.js') + (mode === 'extra-byte' ? 1 : 0);
      if (mode === 'missing-metadata-edge')
        result.metafile.outputs['server.js'].imports = [];
      return result;
    };
    await expect(
      verifyRuntimeEntry({ root, profile, splitChunks: true, build })
    ).rejects.toThrow(/size mismatch/);
  }
);

it('retains bounded plain compiler diagnostics from an AggregateError without stack or source dumps', async () => {
  const root = fixture();
  const build = async () => {
    throw new AggregateError(
      [
        {
          message: 'split-output-refusal',
          position: { lineText: 'must-not-print-source' },
        },
      ],
      'compiler failed'
    );
  };
  const result = verifyRuntimeEntry({ root, profile, build });
  await expect(result).rejects.toThrow(/split-output-refusal/);
  await expect(result).rejects.not.toThrow(/must-not-print-source/);
});

it('preserves default compile-only compiler behavior without requesting runnable split output', async () => {
  const root = fixture();
  let splitting: boolean | undefined;
  const report = await verifyRuntimeEntry({
    root,
    profile,
    build: async (config) => {
      splitting = config.splitting;
      return compiler(root)();
    },
  });
  expect(splitting).toBe(false);
  expect(report.splitChunks).toBe(false);
});

it('verifies a bounded modular runtime graph larger than the original single-bundle-era count', async () => {
  const root = fixture(),
    children = Array.from(
      { length: MAX_RUNTIME_ENTRY_OUTPUTS - 1 },
      (_, index) => 'chunk-' + index + '.js'
    );
  const chunks = new Map([
    [
      'server.js',
      Buffer.from(
        children.map((file) => 'import "./' + file + '";').join('\n')
      ),
    ],
    ...children.map(
      (file) => [file, Buffer.from('export const value=1;')] as const
    ),
  ]);
  const build = async () => {
    const base = await compiler(root)();
    return {
      ...base,
      outputs: [...chunks].map(([path, bytes]) => ({
        path: join(root, path),
        arrayBuffer: async () => Uint8Array.from(bytes).buffer,
      })),
      metafile: {
        ...base.metafile,
        outputs: Object.fromEntries(
          [...chunks].map(([path, bytes]) => [
            path,
            {
              bytes: bytes.length,
              imports:
                path === 'server.js'
                  ? children.map((file) => ({ path: './' + file }))
                  : [],
              inputs: { 'server.ts': { bytesInOutput: bytes.length } },
              ...(path === 'server.js' ? { entryPoint: 'server.ts' } : {}),
            },
          ])
        ),
      },
    };
  };
  const report = await verifyRuntimeEntry({
    root,
    profile,
    splitChunks: true,
    build,
  });
  expect(report.outputs).toHaveLength(MAX_RUNTIME_ENTRY_OUTPUTS);
  expect(report.outputImports).toHaveLength(MAX_RUNTIME_ENTRY_OUTPUTS - 1);
  expect(runtimeEntryReportSchema.parse(report)).toEqual(report);
  const extra = {
    path: 'unused.js',
    sha256: 'a'.repeat(64),
    bytes: 10,
    compiler: 'bun-1.4.4',
    reason: 'unreachable-empty-reexport',
  };
  expect(() =>
    runtimeEntryReportSchema.parse({
      ...report,
      discardedCompilerFacades: [extra],
    })
  ).toThrow('inventory exceeds limit');
  expect(report.compilerByteAdjustments).toEqual([]);
});

async function emittedReport(root: string, code: string) {
  return verifyRuntimeEntry({
    root,
    profile,
    build: async () => {
      const result = await compiler(root)(),
        bytes = Buffer.from(code);
      result.metafile.outputs['server.js'].bytes = bytes.length;
      result.outputs[0].arrayBuffer = async () => Uint8Array.from(bytes).buffer;
      return result;
    },
  });
}
it('records conditional resolver modes from emitted code independently of compiler import metadata', async () => {
  const root = fixture();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ dependencies: { fixture: '1.0.0' } })
  );
  const report = await emittedReport(
    root,
    `import 'fixture';export * from 'fixture';
    const lazy=()=>import('fixture');const required=require('fixture');
    const aliased=__require2('fixture');const meta=import.meta.require('fixture');
    const mod=module.require('fixture');const resolved=require.resolve('fixture');
    export {lazy,required,aliased,meta,mod,resolved};`
  );
  expect(report.externalImports).toEqual(['fixture']);
  expect(report.externalImportSites).toEqual([
    {
      from: 'server.js',
      specifier: 'fixture',
      kind: 'dynamic-import',
      occurrences: 1,
    },
    { from: 'server.js', specifier: 'fixture', kind: 'import', occurrences: 2 },
    {
      from: 'server.js',
      specifier: 'fixture',
      kind: 'require',
      occurrences: 4,
    },
    {
      from: 'server.js',
      specifier: 'fixture',
      kind: 'require-resolve',
      occurrences: 1,
    },
  ]);
});
it.each([
  'fixture/../outside',
  'fixture/./index',
  'fixture//index',
  'fixture/%2e%2e/outside',
  'fixture/file?query',
  'fixture/file#fragment',
  'fixture/with space',
  'https:fixture',
  '@scope/fixture/../../outside',
  'fixture/\u0000hidden',
])(
  'refuses unsafe emitted package subpaths before dependency lookup: %s',
  async (specifier) => {
    const root = fixture();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        dependencies: { fixture: '1.0.0', '@scope/fixture': '1.0.0' },
      })
    );
    await expect(
      emittedReport(root, 'import ' + JSON.stringify(specifier) + ';')
    ).rejects.toThrow(/Unsafe runtime dependency specifier/);
  }
);
it('keeps emitted chunk links unique when both eager and lazy imports use the same output', async () => {
  const root = fixture();
  const report = await verifyRuntimeEntry({
    root,
    profile,
    build: async () => {
      const result = await chunkCompiler(root)(),
        bytes = Buffer.from(
          'import "./lazy.js";export const load=()=>import("./lazy.js");'
        );
      result.metafile.outputs['server.js'].bytes = bytes.length;
      result.outputs[0].arrayBuffer = async () => Uint8Array.from(bytes).buffer;
      return result;
    },
  });
  expect(report.outputImports).toEqual([
    { from: 'server.js', to: 'lazy.js', specifier: './lazy.js' },
  ]);
});

function emptyFacadeCompiler(
  root: string,
  code = 'import {lazy} from "./lazy.js";export {lazy};',
  contributes = false
) {
  const source = 'export const orphan=true;';
  put(root, 'orphan.ts', source);
  return async () => {
    const base = await chunkCompiler(root)(),
      bytes = Buffer.from(code);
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
            bytes: bytes.length,
            imports: [{ path: './lazy.js' }],
            inputs: contributes ? { 'orphan.ts': { bytesInOutput: 1 } } : {},
            entryPoint: 'orphan.ts',
          },
        },
      },
      outputs: [
        ...base.outputs,
        {
          path: join(root, 'orphan.js'),
          arrayBuffer: async () => Uint8Array.from(bytes).buffer,
        },
      ],
    };
  };
}
it('retains the strict raw compiler output reachability check by default even for an inert empty facade', async () => {
  vi.stubGlobal('Bun', { version: '1.4.4' });
  const root = fixture();
  await expect(
    verifyRuntimeEntry({
      root,
      profile,
      splitChunks: true,
      build: emptyFacadeCompiler(root),
    })
  ).rejects.toThrow(/Unreachable/);
});
it('can omit only a checked Bun 1.4.4 empty reexport facade from the packaged graph and records its exact bytes', async () => {
  vi.stubGlobal('Bun', { version: '1.4.4' });
  const root = fixture(),
    report = await verifyRuntimeEntry({
      root,
      profile,
      splitChunks: true,
      discardEmptyCompilerFacades: true,
      build: emptyFacadeCompiler(root),
    });
  expect(report.outputs.map((file) => file.path)).toEqual([
    'lazy.js',
    'server.js',
  ]);
  expect(report.discardedCompilerFacades).toEqual([
    expect.objectContaining({
      path: 'orphan.js',
      compiler: 'bun-1.4.4',
      reason: 'unreachable-empty-reexport',
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    }),
  ]);
  expect(report.outputImports.some((edge) => edge.from === 'orphan.js')).toBe(
    false
  );
  expect(report.dependencyClosureVerified).toBe(false);
});
it.each(['1.3.8', '1.4.3', '1.4.5'])(
  'does not apply the compiler facade rule to unverified compiler version %s',
  async (version) => {
    vi.stubGlobal('Bun', { version });
    const root = fixture();
    await expect(
      verifyRuntimeEntry({
        root,
        profile,
        splitChunks: true,
        discardEmptyCompilerFacades: true,
        build: emptyFacadeCompiler(root),
      })
    ).rejects.toThrow(/Unreachable/);
  }
);
it('never discards unreachable output with source contributors', async () => {
  vi.stubGlobal('Bun', { version: '1.4.4' });
  const root = fixture();
  await expect(
    verifyRuntimeEntry({
      root,
      profile,
      splitChunks: true,
      discardEmptyCompilerFacades: true,
      build: emptyFacadeCompiler(root, undefined, true),
    })
  ).rejects.toThrow(/Unreachable/);
});
it.each([
  'import "./lazy.js";export const value=1;',
  'import "./lazy.js";console.log("side effect");export {};',
  'import "./lazy.js";await Promise.resolve();export {};',
  'import "./lazy.js";export default ()=>42;',
  'export * from "node:fs";',
  'export {};',
  'import "./lazy.js";export {',
])('refuses an unreachable non-facade payload: %s', async (code) => {
  vi.stubGlobal('Bun', { version: '1.4.4' });
  const root = fixture();
  await expect(
    verifyRuntimeEntry({
      root,
      profile,
      splitChunks: true,
      discardEmptyCompilerFacades: true,
      build: emptyFacadeCompiler(root, code),
    })
  ).rejects.toThrow(/Unreachable/);
});

it('compiles only the explicitly selected reviewed migration entry without requiring a server entry', async () => {
  const root = fixture();
  rmSync(join(root, 'server.ts'));
  const entrypoint = 'src/scripts/migrate.ts';
  const source = 'export const migrationFixture = true;';
  put(root, entrypoint, source);
  const bytes = Buffer.from(source);
  const report = await verifyRuntimeEntry({
    root,
    profile,
    entrypoint,
    splitChunks: true,
    build: async (config) => {
      expect(config.entrypoints).toEqual([join(root, entrypoint)]);
      return {
        success: true,
        logs: [],
        metafile: {
          inputs: { [entrypoint]: { bytes: bytes.length, imports: [] } },
          outputs: {
            'migrate.js': {
              bytes: bytes.length,
              imports: [],
              inputs: { [entrypoint]: { bytesInOutput: bytes.length } },
              entryPoint: entrypoint,
            },
          },
        },
        outputs: [
          {
            path: join(root, 'migrate.js'),
            arrayBuffer: async () => Uint8Array.from(bytes).buffer,
          },
        ],
      };
    },
  });
  expect(report.entrypoint).toBe(entrypoint);
  expect(report.inputs.map((file) => file.path)).toEqual([entrypoint]);
  expect(report.outputs.map((file) => file.path)).toEqual(['migrate.js']);
  expect(report.runtimeStarted).toBe(false);
  expect(existsSync(join(root, 'migrate.js'))).toBe(false);
});
it('requires the selected migration source before invoking the compiler', async () => {
  const root = fixture(),
    build = vi.fn(compiler(root));
  await expect(
    verifyRuntimeEntry({
      root,
      profile,
      entrypoint: 'src/scripts/migrate.ts',
      build,
    })
  ).rejects.toThrow('Runtime entry and TypeScript configuration');
  expect(build).not.toHaveBeenCalled();
});
it.each([
  '../server.ts',
  'src/scripts/other.ts',
  'server.js',
  'SERVER.TS',
  '',
  null,
  {},
  123,
])('refuses arbitrary runtime compilation entry %j', (entry) => {
  expect(() => runtimeEntrySource(entry)).toThrow(
    'server or the migration runner'
  );
});
it('keeps the existing server entry as the exact default', () => {
  expect(runtimeEntrySource(undefined)).toBe('server.ts');
  expect(runtimeEntrySource('server.ts')).toBe('server.ts');
  expect(runtimeEntrySource('src/scripts/migrate.ts')).toBe(
    'src/scripts/migrate.ts'
  );
});

it('checks native dependencies even when missing from the compiler import table', async () => {
  const root = fixture();
  const code =
    'import {createRequire} from "module";createRequire(import.meta.url)("native-addon");';
  await expect(emittedReport(root, code)).rejects.toThrow(
    'Undeclared runtime dependency: native-addon'
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ dependencies: { 'native-addon': '1.0.0' } })
  );
  const report = await emittedReport(root, code);
  expect(report.externalImportSites).toContainEqual({
    from: 'server.js',
    specifier: 'native-addon',
    kind: 'require',
    occurrences: 1,
  });
});
