// @vitest-environment node
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import {
  type RuntimeArtifactPolicy,
  inspectRuntimeArtifact,
  parseRuntimeArtifactPolicy,
  verifyRuntimeArtifactManifest,
} from '../indigo/runtime-artifact';
import { runRuntimeArtifactCli } from '../indigo/runtime-artifact-cli';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

const cli = resolve('scripts/verify-runtime-artifact.ts');
const tsxLoader = pathToFileURL(
  createRequire(import.meta.url).resolve('tsx')
).href;
const basePolicy: RuntimeArtifactPolicy = {
  formatVersion: 1,
  profile: 'free',
  sourceRevision: 'a'.repeat(40),
  sourceManifestSha256: 'b'.repeat(64),
  modules: ['core-payments'],
  omittedModules: ['core-chat', 'core-store'],
  omittedProjectFiles: ['src/app/chat/page.tsx'],
  forbiddenPackages: ['@private/provider'],
  appDirectory: '.',
  distDirectory: '.next',
  entrypoints: ['server.js'],
};
interface Fixture {
  root: string;
  artifact: string;
  policy: RuntimeArtifactPolicy;
  put: (p: string, content: string | Buffer) => void;
  trace: (files: string[]) => void;
}
function fixture<T>(run: (f: Fixture) => T, app = '.'): T {
  const root = mkdtempSync(join(tmpdir(), 'indigo-runtime-artifact-'));
  const artifact = join(root, 'artifact');
  mkdirSync(artifact);
  const put = (p: string, content: string | Buffer) => {
    const target = join(artifact, p);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const prefix = app === '.' ? '' : app + '/';
  const up = app === '.' ? '' : '../'.repeat(app.split('/').length);
  const trace = (files: string[]) =>
    put(prefix + 'server.js.nft.json', JSON.stringify({ version: 1, files }));
  put(prefix + 'package.json', '{"name":"synthetic-runtime","private":true}');
  put(
    prefix + 'server.js',
    'throw new Error("This runtime must never be executed");'
  );
  put(prefix + '.next/BUILD_ID', 'synthetic-build\n');
  put(
    prefix + '.next/required-server-files.json',
    JSON.stringify({
      version: 1,
      config: { distDir: '.next' },
      files: [
        '.next/server/app-paths-manifest.json',
        '.next/server/app/page.js',
      ],
    })
  );
  put(
    prefix + '.next/build-manifest.json',
    JSON.stringify({
      devFiles: [],
      polyfillFiles: [],
      lowPriorityFiles: [],
      rootMainFiles: ['static/chunks/client.js'],
      rootMainFilesTree: {},
      pages: {},
    })
  );
  put(
    prefix + '.next/server/app/page_client-reference-manifest.js',
    'globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});globalThis.__RSC_MANIFEST["/page"]=' +
      JSON.stringify({
        clientModules: {
          'app/Widget.jsx': { chunks: ['123', 'static/chunks/client.js'] },
        },
        entryCSSFiles: {},
      }) +
      ';'
  );
  put(
    prefix + '.next/server/app-paths-manifest.json',
    '{"/page":"app/page.js"}'
  );
  put(
    prefix + '.next/server/app/page.js',
    'module.exports = "Synthetic route";'
  );
  put(
    prefix + '.next/static/chunks/client.js',
    'globalThis.fixture = "Synthetic";'
  );
  put('node_modules/runtime/index.js', 'module.exports = {};');
  put('node_modules/runtime/package.json', '{"name":"runtime"}');
  trace([
    'package.json',
    '.next/server/app/page.js',
    up + 'node_modules/runtime/index.js',
    up + 'node_modules/runtime/package.json',
  ]);
  try {
    return run({
      root,
      artifact,
      policy: { ...structuredClone(basePolicy), appDirectory: app },
      put,
      trace,
    });
  } finally {
    const target = realpathSync(root);
    if (
      dirname(target) !== realpathSync(tmpdir()) ||
      !basename(target).startsWith('indigo-runtime-artifact-') ||
      lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unexpected artifact fixture cleanup path');
    rmSync(target, { recursive: true, force: true });
  }
}
it('produces deterministic measured hashes without executing or modifying the artifact', () => {
  const a = fixture((f) => {
    const before = readdirSync(f.artifact),
      first = inspectRuntimeArtifact(f.artifact, f.policy);
    expect(inspectRuntimeArtifact(f.artifact, f.policy)).toEqual(first);
    expect(verifyRuntimeArtifactManifest(f.artifact, f.policy, first)).toEqual(
      first
    );
    expect(first.files.find((x) => x.path === 'server.js')?.sha256).toBe(
      createHash('sha256')
        .update(readFileSync(join(f.artifact, 'server.js')))
        .digest('hex')
    );
    expect(readdirSync(f.artifact)).toEqual(before);
    return first;
  });
  fixture((f) =>
    expect(inspectRuntimeArtifact(f.artifact, f.policy)).toEqual(a)
  );
});
it('supports nested monorepo apps with every trace inside the artifact root', () => {
  fixture(
    (f) =>
      expect(inspectRuntimeArtifact(f.artifact, f.policy).nextBuildId).toBe(
        'synthetic-build'
      ),
    'apps/brand'
  );
});
it.each([
  { modules: ['core-chat'] },
  { modules: ['core-payments', 'core-payments'] },
  { omittedModules: ['core-chat', 'core-chat'] },
  { entrypoints: ['../server.js'] },
  { omittedProjectFiles: ['app/chat/page.tsx'] },
  { appDirectory: '../app' },
  { distDirectory: '/absolute' },
  { sourceManifestSha256: 'bad' },
  { forbiddenPackages: ['@private/provider', '@private/provider'] },
])('refuses malformed or ambiguous policy %j', (patch) =>
  expect(() =>
    parseRuntimeArtifactPolicy({ ...basePolicy, ...patch })
  ).toThrow()
);
it.each([
  '.env',
  '.env.production',
  'key.pem',
  '.git/config',
  '.aws/credentials',
  '.next/cache/private.json',
  '.next/dev/chunks/development.js',
  'private-storage/object',
  'nested.tgz',
])('refuses forbidden runtime material at %s', (p) => {
  fixture((f) => {
    f.put(p, 'Synthetic only');
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow();
  });
});
it.each([
  'server.js',
  '.next/BUILD_ID',
  '.next/required-server-files.json',
  '.next/server/app-paths-manifest.json',
  'node_modules/runtime/index.js',
])('refuses missing runtime/trace prerequisite %s', (p) => {
  fixture((f) => {
    rmSync(join(f.artifact, p));
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow();
  });
});
it.each(['../outside.js', '/outside.js', 'C:/outside.js', '..\\outside.js'])(
  'refuses escaping/nonportable trace %s',
  (p) => {
    fixture((f) => {
      f.trace([p]);
      expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow();
    });
  }
);
it('refuses future trace formats and malformed JSON rather than guessing', () => {
  fixture((f) => {
    f.put('server.js.nft.json', '{"version":2,"files":[]}');
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow();
    f.put('server.js.nft.json', '{"version":');
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Invalid artifact JSON'
    );
  });
});
it('requires at least one runtime trace', () => {
  fixture((f) => {
    rmSync(join(f.artifact, 'server.js.nft.json'));
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'no runtime file traces'
    );
  });
});
it.each([
  ['src/core-chat/secret.ts', 'Synthetic'],
  [
    '.next/static/chunks/leak.js',
    'const x="webpack://app/./src/core-chat/private.ts";',
  ],
  [
    '.next/server/windows.js',
    'const x="E:\\\\repo\\\\src\\\\core-chat\\\\private.ts";',
  ],
  ['.next/server/escaped.js', 'const x="src\\/core-store\\/private.ts";'],
])('refuses omitted module paths/markers in %s', (p, c) => {
  fixture((f) => {
    f.put(p, c);
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      /Omitted module/
    );
  });
});
it('refuses an omitted route even after compilation removes its source module names', () => {
  fixture((f) => {
    f.put(
      '.next/server/app-paths-manifest.json',
      '{"/chat/page":"app/chat/page.js"}'
    );
    f.put('.next/server/app/chat/page.js', 'module.exports = {};');
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Omitted app route'
    );
  });
});
it('combines a server source-map sourceRoot with its relative sources', () => {
  fixture((f) => {
    f.put(
      'debug.map',
      JSON.stringify({
        version: 3,
        sourceRoot: 'webpack://repo/src/core-chat',
        sources: ['private.ts'],
      })
    );
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      /Omitted module/
    );
  });
});
it('checks omitted project wrappers in source maps independently of module folders', () => {
  fixture((f) => {
    f.put(
      'debug.map',
      JSON.stringify({ sources: ['webpack://repo/./src/app/chat/page.tsx'] })
    );
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Omitted project file'
    );
  });
});
it.each([
  '.next/static/chunks/client.js.map',
  'public/code.ts',
  'public/debug.map',
])('refuses public source/debug file %s', (p) => {
  fixture((f) => {
    f.put(p, '{}');
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Public source/debug'
    );
  });
});
it.each([
  '//# sourceMappingURL=client.js.map',
  '/*# sourceMappingURL=data:application/json;base64,e30= */',
])('refuses public map reference %s', (comment) => {
  fixture((f) => {
    f.put('.next/static/chunks/client.js', 'globalThis.x=1;\n' + comment);
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Public source-map reference'
    );
  });
});
it('permits plain module-name labels and text that is not a source-map comment', () => {
  fixture((f) => {
    f.put(
      '.next/static/chunks/client.js',
      'const labels=["core-chat"]; const label="sourceMappingURL=plain text";'
    );
    expect(
      inspectRuntimeArtifact(f.artifact, f.policy).files.length
    ).toBeGreaterThan(0);
  });
});
it('refuses forbidden scoped packages and untraced extra dependency files', () => {
  fixture((f) => {
    f.put('node_modules/@private/provider/index.js', 'module.exports={};');
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Forbidden runtime package'
    );
    rmSync(join(f.artifact, 'node_modules/@private/provider/index.js'));
    f.put('node_modules/runtime/unneeded.js', 'module.exports={};');
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Untraced runtime dependency'
    );
  });
});
it('permits dependency licence notices without treating them as executable closure', () => {
  fixture((f) => {
    f.put('node_modules/runtime/LICENSE.txt', 'Synthetic licence notice');
    expect(
      inspectRuntimeArtifact(f.artifact, f.policy).files.some((x) =>
        x.path.endsWith('LICENSE.txt')
      )
    ).toBe(true);
  });
});
it('refuses dependency junctions and symlink artifact roots', () => {
  fixture((f) => {
    const external = join(f.root, 'external');
    mkdirSync(external);
    symlinkSync(external, join(f.artifact, 'linked'), 'junction');
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'symlink'
    );
    rmSync(join(f.artifact, 'linked'));
    symlinkSync(f.artifact, join(f.root, 'alias'), 'junction');
    expect(() =>
      inspectRuntimeArtifact(join(f.root, 'alias'), f.policy)
    ).toThrow('regular directory');
  });
});
it('refuses oversized files before reading their bytes', () => {
  fixture((f) => {
    f.put('huge.bin', '');
    truncateSync(join(f.artifact, 'huge.bin'), 128 * 1024 * 1024 + 1);
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'byte limit'
    );
  });
});
it('detects content, inventory and approved-policy changes against an earlier manifest', () => {
  fixture((f) => {
    const original = inspectRuntimeArtifact(f.artifact, f.policy);
    f.put('server.js', 'module.exports = "Changed";');
    expect(() =>
      verifyRuntimeArtifactManifest(f.artifact, f.policy, original)
    ).toThrow('does not match');
    expect(() =>
      verifyRuntimeArtifactManifest(
        f.artifact,
        { ...f.policy, sourceRevision: 'c'.repeat(40) },
        original
      )
    ).toThrow('does not match');
    const second = inspectRuntimeArtifact(f.artifact, f.policy);
    f.put('public/new.txt', 'Synthetic');
    expect(() =>
      verifyRuntimeArtifactManifest(f.artifact, f.policy, second)
    ).toThrow('does not match');
  });
});
it('writes/verifies only an external exclusive manifest through the actual CLI handler', () => {
  fixture((f) => {
    const policy = join(f.root, 'policy.json'),
      manifest = join(f.root, 'manifest.json');
    writeFileSync(policy, JSON.stringify(f.policy));
    const run = (args: string[]) => {
      const output: string[] = [];
      runRuntimeArtifactCli(
        ['--artifact', f.artifact, '--policy', policy, ...args],
        (line) => output.push(line)
      );
      return output.join('\n');
    };
    const result: unknown = JSON.parse(run(['--write-manifest', manifest]));
    expect(result).toMatchObject({
      staticArtifactVerified: true,
      runtimeStarted: false,
    });
    const saved = readFileSync(manifest, 'utf8');
    expect(JSON.parse(run(['--check-manifest', manifest]))).toEqual(result);
    expect(() => run(['--write-manifest', manifest])).toThrow();
    expect(readFileSync(manifest, 'utf8')).toBe(saved);
    expect(() =>
      run(['--write-manifest', join(f.artifact, 'manifest.json')])
    ).toThrow();
    expect(existsSync(join(f.artifact, 'manifest.json'))).toBe(false);
  });
});
it('refuses policy files inside the artifact through the actual CLI handler', () => {
  fixture((f) => {
    const p = join(f.artifact, 'policy.json');
    writeFileSync(p, JSON.stringify(f.policy));
    expect(() =>
      runRuntimeArtifactCli(['--artifact', f.artifact, '--policy', p], () => {})
    ).toThrow('must stay outside');
  });
});

it('requires all browser bootstrap chunks referenced by the build manifest', () => {
  fixture((f) => {
    rmSync(join(f.artifact, '.next/static/chunks/client.js'));
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Required artifact file missing'
    );
  });
});
it.each(['static/chunks/extra.js', 'static/css/extra.css'])(
  'checks browser component and CSS dependency %s',
  (file) => {
    fixture((f) => {
      f.put(
        '.next/server/app/page_client-reference-manifest.js',
        'globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});globalThis.__RSC_MANIFEST["/page"]=' +
          JSON.stringify({
            clientModules: { 'app/Widget.jsx': { chunks: ['123', file] } },
            entryCSSFiles: {
              'app/layout': [{ path: 'static/css/extra.css', inlined: false }],
            },
          }) +
          ';'
      );
      expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
        'Required artifact file missing'
      );
    });
  }
);
it('never executes arbitrary JavaScript disguised as a client reference manifest', () => {
  fixture((f) => {
    f.put(
      '.next/server/app/page_client-reference-manifest.js',
      'throw new Error("Never execute me");'
    );
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Unknown client reference manifest format'
    );
  });
});
it('rejects unpaired browser chunk entries and unsafe bootstrap paths', () => {
  fixture((f) => {
    f.put(
      '.next/server/app/page_client-reference-manifest.js',
      'globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});globalThis.__RSC_MANIFEST["/page"]=' +
        JSON.stringify({
          clientModules: { 'app/Widget.jsx': { chunks: ['123'] } },
          entryCSSFiles: {},
        }) +
        ';'
    );
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Invalid browser chunk pairs'
    );
    f.put(
      '.next/build-manifest.json',
      JSON.stringify({
        devFiles: [],
        polyfillFiles: [],
        lowPriorityFiles: [],
        rootMainFiles: ['../private.js'],
        rootMainFilesTree: {},
        pages: {},
      })
    );
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow();
  });
});

it.each([
  '.env.example',
  '.private-storage/object',
  '.claude/settings.json',
  '.mcp.json',
  'public/uploads/customer.png',
  '.next/static/development/hot-update.js',
])(
  'keeps local settings, actual private blobs and customer uploads out of artifacts: %s',
  (p) => {
    fixture((f) => {
      f.put(p, 'Synthetic only');
      expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow();
    });
  }
);
it('refuses development bootstrap chunks and a mismatched production dist directory', () => {
  fixture((f) => {
    f.put(
      '.next/build-manifest.json',
      JSON.stringify({
        devFiles: ['static/chunks/client.js'],
        polyfillFiles: [],
        lowPriorityFiles: [],
        rootMainFiles: [],
        rootMainFilesTree: {},
        pages: {},
      })
    );
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Development bootstrap'
    );
    f.put(
      '.next/required-server-files.json',
      JSON.stringify({
        version: 1,
        config: { distDir: 'other' },
        files: ['.next/server/app-paths-manifest.json'],
      })
    );
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'dist directory'
    );
  });
});
it('refuses a manifest destination whose parent junction resolves into the artifact', () => {
  fixture((f) => {
    const p = join(f.root, 'policy.json');
    writeFileSync(p, JSON.stringify(f.policy));
    const alias = join(f.root, 'artifact-alias');
    symlinkSync(f.artifact, alias, 'junction');
    expect(() =>
      runRuntimeArtifactCli(
        [
          '--artifact',
          f.artifact,
          '--policy',
          p,
          '--write-manifest',
          join(alias, 'manifest.json'),
        ],
        () => {}
      )
    ).toThrow('must stay outside');
    expect(existsSync(join(f.artifact, 'manifest.json'))).toBe(false);
  });
});

it('normalizes Windows-produced manifest separators while retaining canonical portable inventory paths', () => {
  fixture((f) => {
    f.put(
      '.next/required-server-files.json',
      JSON.stringify({
        version: 1,
        config: { distDir: '.next' },
        files: ['.next\\server\\app-paths-manifest.json'],
      })
    );
    f.put(
      '.next/server/app-paths-manifest.json',
      JSON.stringify({ '/page': 'app\\page.js' })
    );
    f.put(
      '.next/build-manifest.json',
      JSON.stringify({
        devFiles: [],
        polyfillFiles: [],
        lowPriorityFiles: [],
        rootMainFiles: ['static\\chunks\\client.js'],
        rootMainFilesTree: {},
        pages: {},
      })
    );
    f.trace([
      'package.json',
      'node_modules\\runtime\\index.js',
      'node_modules\\runtime\\package.json',
    ]);
    const result = inspectRuntimeArtifact(f.artifact, f.policy);
    expect(result.files.every((x) => !x.path.includes('\\'))).toBe(true);
    expect(
      result.files.some((x) => x.path === 'node_modules/runtime/index.js')
    ).toBe(true);
  });
});

it('reports a bounded CLI failure without evaluating artifact code or exposing stack dumps', () => {
  fixture((f) => {
    const policy = join(f.root, 'policy.json');
    writeFileSync(policy, JSON.stringify(f.policy));
    f.trace([
      'node_modules/next/dist/compiled/next-server/server.runtime.prod.js',
    ]);
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        tsxLoader,
        cli,
        '--artifact',
        f.artifact,
        '--policy',
        policy,
      ],
      {
        cwd: f.root,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Required artifact file missing');
    expect(result.stderr).not.toContain('at inspectRuntimeArtifact');
    expect(result.stderr.length).toBeLessThan(4098);
  });
});

it('requires an explicit native compiler run and keeps fixture help side-effect free', () => {
  fixture((f) => {
    const native = resolve('scripts/verify-runtime-artifact-fixture.ts'),
      before = readdirSync(f.root);
    const help = spawnSync(
      process.execPath,
      ['--import', tsxLoader, native, '--help'],
      {
        cwd: f.root,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      }
    );
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--run');
    const absent = spawnSync(
      process.execPath,
      ['--import', tsxLoader, native],
      {
        cwd: f.root,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      }
    );
    expect(absent.status).toBe(1);
    expect(absent.stderr).toContain('Explicit --run required');
    expect(readdirSync(f.root)).toEqual(before);
  });
});

it.each([
  '.volume.json',
  'custom-storage/.volume.json',
  'custom-storage/.publication-stage-fixture/open/manifest.json',
])(
  'refuses private publication data even in a custom runtime storage directory: %s',
  (p) => {
    fixture((f) => {
      f.put(p, '{"version":1}');
      expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
        /Private publication/
      );
    });
  }
);

it.each(['LICENSE-MIT', 'COPYING', 'COPYING.LESSER', 'NOTICE_apache-2.0.txt'])(
  'permits an inert package-root notice alongside traced package metadata: %s',
  (name) => {
    fixture((f) => {
      f.put('node_modules/runtime/' + name, 'Synthetic package notice');
      expect(
        inspectRuntimeArtifact(f.artifact, f.policy).files.some((file) =>
          file.path.endsWith('/' + name)
        )
      ).toBe(true);
    });
  }
);
it.each([
  'LICENSE.js',
  'NOTICE.mjs',
  'COPYING.node',
  'LICENSE-loader.ts',
  'assets/LICENSE',
])(
  'requires a real trace for executable or non-package-root notice-like payload: %s',
  (name) => {
    fixture((f) => {
      f.put('node_modules/runtime/' + name, 'Synthetic payload');
      expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
        /Untraced runtime dependency file/
      );
    });
  }
);

it('records traced directory presence without making it cover dependency payloads', () => {
  fixture((f) => {
    f.trace([
      'node_modules',
      'node_modules/runtime/index.js',
      'node_modules/runtime/package.json',
    ]);
    const manifest = inspectRuntimeArtifact(f.artifact, f.policy);
    expect(manifest.traceDirectories).toEqual(['node_modules']);
    expect(
      verifyRuntimeArtifactManifest(f.artifact, f.policy, manifest)
    ).toEqual(manifest);
    f.put('node_modules/runtime/untraced.js', 'module.exports=true');
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      /Untraced runtime dependency file/
    );
  });
});
it('does not accept a directory-only dependency trace in place of exact file closure', () => {
  fixture((f) => {
    f.trace(['node_modules']);
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      /Untraced runtime dependency file/
    );
  });
});
it('requires an explicitly traced empty data directory to stay present', () => {
  fixture((f) => {
    mkdirSync(join(f.artifact, 'data/empty'), { recursive: true });
    f.trace([
      'node_modules/runtime/index.js',
      'node_modules/runtime/package.json',
      'data/empty',
    ]);
    const manifest = inspectRuntimeArtifact(f.artifact, f.policy);
    expect(manifest.traceDirectories).toEqual(['data/empty']);
    rmdirSync(join(f.artifact, 'data/empty'));
    expect(() =>
      verifyRuntimeArtifactManifest(f.artifact, f.policy, manifest)
    ).toThrow();
  });
});
it.each(['uploads', 'public/uploads', '.private-storage', 'src/core-chat'])(
  'refuses forbidden traced directory %s',
  (directory) => {
    fixture((f) => {
      mkdirSync(join(f.artifact, directory), { recursive: true });
      f.trace([
        'node_modules/runtime/index.js',
        'node_modules/runtime/package.json',
        directory,
      ]);
      expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
        /refused|Omitted/
      );
    });
  }
);

it('checks URL-encoded dynamic route browser chunks against their decoded disk path', () => {
  fixture((f) => {
    const asset = 'static/chunks/app/[...slug]/page.js';
    f.put('.next/' + asset, 'globalThis.syntheticDynamicChunk = true;');
    f.put(
      '.next/server/app/page_client-reference-manifest.js',
      'globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});globalThis.__RSC_MANIFEST["/page"]=' +
        JSON.stringify({
          clientModules: {
            'app/Widget.jsx': {
              chunks: ['123', asset.replace('[...slug]', '%5B...slug%5D')],
            },
          },
          entryCSSFiles: {},
        }) +
        ';'
    );
    expect(
      inspectRuntimeArtifact(f.artifact, f.policy).files.some(
        (file) => file.path === '.next/' + asset
      )
    ).toBe(true);
    rmSync(join(f.artifact, '.next/' + asset));
    expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow(
      'Required artifact file missing'
    );
  });
});
it.each(['%2e%2e', '%2f', '%5c', '%00', '%3a', '%', '%GG'])(
  'refuses unsafe or malformed encoded browser segment %s',
  (segment) => {
    fixture((f) => {
      f.put(
        '.next/server/app/page_client-reference-manifest.js',
        'globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});globalThis.__RSC_MANIFEST["/page"]=' +
          JSON.stringify({
            clientModules: {
              'app/Widget.jsx': {
                chunks: ['123', 'static/chunks/' + segment + '/page.js'],
              },
            },
            entryCSSFiles: {},
          }) +
          ';'
      );
      expect(() => inspectRuntimeArtifact(f.artifact, f.policy)).toThrow();
    });
  }
);

it.each(['.', 'apps/web'])(
  'excludes module mail in %s without excluding other brands or templates',
  (app) => {
    fixture((f) => {
      const path = 'emails/de/notice.html';
      const policy = { ...f.policy, omittedProjectFiles: [path] };
      const prefix = app === '.' ? '' : app + '/';
      f.put(prefix + 'emails/de/other.html', 'ok');
      expect(() => inspectRuntimeArtifact(f.artifact, policy)).not.toThrow();
      f.put(prefix + path, 'excluded');
      expect(() => inspectRuntimeArtifact(f.artifact, policy)).toThrow(
        'Omitted project file'
      );
    }, app);
  }
);
it.each([
  'emails/secret.env',
  'emails/layout.html',
  'emails/de/script.js',
  'other/sk/notice.html',
])('rejects invalid mail omission %s', (path) => {
  expect(() =>
    parseRuntimeArtifactPolicy({ ...basePolicy, omittedProjectFiles: [path] })
  ).toThrow();
});
