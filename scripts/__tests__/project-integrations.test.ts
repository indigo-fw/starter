// @vitest-environment node
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import {
  parseProjectIntegrations,
  projectIntegrationOwnsImport,
  readProjectIntegrations,
  requireProjectIntegrationModules,
  requireRemovableProjectModule,
  validateProjectIntegrations,
} from '../indigo/project-integrations';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const definition = {
  id: 'private-scenes',
  requires: ['core-chat', 'core-chat-scenes'],
  projectFiles: ['config/deps/private-scenes.ts'],
};
const manifests = [
  { id: 'core-chat', projectFiles: ['config/deps/chat-deps.ts'] },
  { id: 'core-chat-scenes', projectFiles: [] },
];
const manifest = (integrations: unknown[] = [definition]) => ({
  formatVersion: 1,
  integrations,
});
function fixture<T>(run: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'indigo-project-integration-'));
  try {
    return run(root);
  } finally {
    const target = resolve(root);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith('indigo-project-integration-')
    )
      throw new Error('Unexpected integration fixture cleanup path');
    rmSync(target, { recursive: true, force: true });
  }
}
function file(root: string, name: string, body: string): void {
  const target = join(root, name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
}
it('requires exact file ownership and declared dependencies rather than a broad import exemption', () => {
  const config = parseProjectIntegrations(manifest());
  validateProjectIntegrations(config, manifests);
  requireProjectIntegrationModules(config, ['core-chat', 'core-chat-scenes']);
  expect(
    projectIntegrationOwnsImport(
      config,
      'config/deps/private-scenes.ts',
      'core-chat-scenes'
    )
  ).toBe(true);
  expect(
    projectIntegrationOwnsImport(
      config,
      'config/deps/other.ts',
      'core-chat-scenes'
    )
  ).toBe(false);
  expect(
    projectIntegrationOwnsImport(
      config,
      'config/deps/private-scenes.ts',
      'core-chat-gifts'
    )
  ).toBe(false);
});
it('refuses module removal while preserving unrelated modules and all project files', () => {
  const config = parseProjectIntegrations(manifest());
  expect(() =>
    requireRemovableProjectModule('core-chat-scenes', config)
  ).toThrow('project integrations require it: private-scenes');
  expect(() =>
    requireRemovableProjectModule('core-chat-gifts', config)
  ).not.toThrow();
  expect(config[0]?.projectFiles).toEqual(definition.projectFiles);
});
it('cannot install or unlock an unselected paid dependency through a declaration', () => {
  const config = parseProjectIntegrations(manifest());
  expect(() => requireProjectIntegrationModules(config, ['core-chat'])).toThrow(
    'requires selected module core-chat-scenes'
  );
});
it('rejects unknown dependencies and claiming a shared module scaffold', () => {
  expect(() =>
    validateProjectIntegrations(
      parseProjectIntegrations(
        manifest([{ ...definition, requires: ['core-unknown'] }])
      ),
      manifests
    )
  ).toThrow('Unknown project integration module');
  expect(() =>
    validateProjectIntegrations(
      parseProjectIntegrations(
        manifest([
          { ...definition, projectFiles: ['config/deps/chat-deps.ts'] },
        ])
      ),
      manifests
    )
  ).toThrow('cannot claim a shared module scaffold');
});
it.each([
  '../secrets.ts',
  'src/config/private.ts',
  'core/lib/private.ts',
  'core-chat/private.ts',
  'config/../private.ts',
  'config/secret.env',
  'config/.env',
  'C:/private.ts',
])('rejects unsafe or non-project integration path %s', (path) => {
  expect(() =>
    parseProjectIntegrations(
      manifest([{ ...definition, projectFiles: [path] }])
    )
  ).toThrow();
});
it('rejects duplicate ids, duplicate dependencies and case-folded file ownership collisions', () => {
  expect(() =>
    parseProjectIntegrations(manifest([definition, definition]))
  ).toThrow();
  expect(() =>
    parseProjectIntegrations(
      manifest([{ ...definition, requires: ['core-chat', 'core-chat'] }])
    )
  ).toThrow();
  expect(() =>
    parseProjectIntegrations(
      manifest([
        definition,
        {
          ...definition,
          id: 'other',
          projectFiles: ['config/DEPS/private-scenes.ts'],
        },
      ])
    )
  ).toThrow();
});
it('rejects unknown manifest versions, extra keys and oversized declarations', () => {
  expect(() =>
    parseProjectIntegrations({ formatVersion: 2, integrations: [] })
  ).toThrow();
  expect(() =>
    parseProjectIntegrations({ ...manifest(), ignoreMissing: true })
  ).toThrow();
  expect(() =>
    parseProjectIntegrations(
      manifest([
        {
          ...definition,
          projectFiles: Array.from(
            { length: 257 },
            (_, i) => 'config/private-' + i + '.ts'
          ),
        },
      ])
    )
  ).toThrow();
});
it('is backwards compatible when the optional manifest is absent and reads a valid manifest without writes', () =>
  fixture((root) => {
    expect(readProjectIntegrations(root)).toEqual([]);
    file(root, 'indigo.project.json', JSON.stringify(manifest()));
    file(root, 'src/config/deps/private-scenes.ts', 'export {};');
    const before = readFileSync(join(root, 'indigo.project.json'), 'utf8');
    const config = readProjectIntegrations(root);
    validateProjectIntegrations(config, manifests, root);
    expect(readFileSync(join(root, 'indigo.project.json'), 'utf8')).toBe(
      before
    );
  }));
it('refuses missing project sources, invalid JSON and non-file manifests', () =>
  fixture((root) => {
    file(root, 'src/config/placeholder.ts', 'export {};');
    expect(() =>
      validateProjectIntegrations(
        parseProjectIntegrations(manifest()),
        manifests,
        root
      )
    ).toThrow('missing or outside');
    file(root, 'indigo.project.json', '{broken');
    expect(() => readProjectIntegrations(root)).toThrow(
      'Invalid indigo.project.json manifest'
    );
    rmSync(join(root, 'indigo.project.json'));
    mkdirSync(join(root, 'indigo.project.json'));
    expect(() => readProjectIntegrations(root)).toThrow(
      'Invalid indigo.project.json file'
    );
  }));
it('module removal checks the project dependency before prompts or mutations', () => {
  const source = ts.createSourceFile(
    'scripts/indigo.ts',
    readFileSync(resolve('scripts/indigo.ts'), 'utf8'),
    ts.ScriptTarget.Latest,
    true
  );
  const remove = source.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'remove'
  );
  expect(remove && ts.isFunctionDeclaration(remove)).toBe(true);
  if (!remove || !ts.isFunctionDeclaration(remove) || !remove.body)
    throw new Error('Removal entry missing');
  let guard: number | undefined;
  const mutations: number[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === 'requireRemovableProjectModule')
        guard = node.getStart(source);
      if (
        [
          'confirm',
          'removeFromConfig',
          'run',
          'rmSync',
          'writeFileSync',
        ].includes(node.expression.text)
      )
        mutations.push(node.getStart(source));
    }
    ts.forEachChild(node, visit);
  }
  visit(remove.body);
  expect(guard).toBeDefined();
  expect(mutations.length).toBeGreaterThan(0);
  expect(
    mutations.every((position) => guard !== undefined && position > guard)
  ).toBe(true);
});
it(
  'actual sync refuses an unsatisfied integration before creating generated files',
  () =>
    fixture((root) => {
      file(
        root,
        'indigo.config.ts',
        "export default [{id:'core-chat',projectFiles:[]}];"
      );
      file(root, 'indigo.project.json', JSON.stringify(manifest()));
      file(root, 'src/config/deps/private-scenes.ts', 'export {};');
      const before = readFileSync(join(root, 'indigo.config.ts'), 'utf8');
      const result = spawnSync(
        'bun',
        ['--no-install', 'run', resolve('scripts/sync-modules.ts')],
        {
          cwd: root,
          env: sourceVerificationEnvironment(process.env),
          encoding: 'utf8',
          timeout: 60_000,
        }
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'Unknown project integration module core-chat-scenes'
      );
      expect(existsSync(join(root, 'src/generated'))).toBe(false);
      expect(readFileSync(join(root, 'indigo.config.ts'), 'utf8')).toBe(before);
    }),
  10000
);

it('refuses a declaration that omits a module actually imported by its owned source', () =>
  fixture((root) => {
    file(
      root,
      'src/config/deps/private-scenes.ts',
      "import '@/core-chat-scenes/lib/policy';"
    );
    const config = parseProjectIntegrations(
      manifest([{ ...definition, requires: ['core-chat'] }])
    );
    expect(() => validateProjectIntegrations(config, manifests, root)).toThrow(
      'undeclared module import core-chat-scenes'
    );
  }));

it('validates exact private asset bytes and hash without parsing them as code', () =>
  fixture((root) => {
    const body = 'synthetic private model';
    const asset = {
      path: 'config/models/private.onnx',
      bytes: Buffer.byteLength(body),
      sha256: createHash('sha256').update(body).digest('hex'),
    };
    file(root, 'src/config/deps/private-scenes.ts', 'export {};');
    file(root, 'src/' + asset.path, body);
    const config = parseProjectIntegrations(
      manifest([{ ...definition, projectAssets: [asset] }])
    );
    validateProjectIntegrations(config, manifests, root);
    expect(() => requireProjectIntegrationModules(config, [])).toThrow(
      'requires selected module'
    );
    expect(() => requireRemovableProjectModule('core-chat', config)).toThrow(
      'project integrations require'
    );
    file(root, 'src/' + asset.path, 'x'.repeat(asset.bytes));
    expect(() => validateProjectIntegrations(config, manifests, root)).toThrow(
      'asset hash mismatch'
    );
    file(root, 'src/' + asset.path, body + 'x');
    expect(() => validateProjectIntegrations(config, manifests, root)).toThrow(
      'asset size mismatch'
    );
  }));
it.each([
  'app/public/model.onnx',
  'public/model.onnx',
  'config/../../model.onnx',
  'config/model.exe',
  'config/model.ts',
  'config/.env',
])('rejects unsafe or executable project asset %s', (path) => {
  expect(() =>
    parseProjectIntegrations(
      manifest([
        {
          ...definition,
          projectAssets: [{ path, bytes: 1, sha256: 'a'.repeat(64) }],
        },
      ])
    )
  ).toThrow();
});
it('refuses duplicate asset ownership, oversized assets and malformed fingerprints', () => {
  const asset = { path: 'config/model.onnx', bytes: 1, sha256: 'a'.repeat(64) };
  for (const value of [
    manifest([{ ...definition, projectAssets: [asset, asset] }]),
    manifest([
      {
        ...definition,
        projectAssets: [{ ...asset, bytes: 32 * 1024 * 1024 + 1 }],
      },
    ]),
    manifest([
      { ...definition, projectAssets: [{ ...asset, sha256: 'wrong' }] },
    ]),
    manifest([
      {
        ...definition,
        projectAssets: [{ ...asset, path: 'config/DEPS/private-scenes.ts' }],
      },
    ]),
  ])
    expect(() => parseProjectIntegrations(value)).toThrow();
});
it('refuses missing private assets and shared scaffold takeover', () =>
  fixture((root) => {
    file(root, 'src/config/deps/private-scenes.ts', 'export {};');
    const asset = {
      path: 'config/model.onnx',
      bytes: 1,
      sha256: 'a'.repeat(64),
    };
    const config = parseProjectIntegrations(
      manifest([{ ...definition, projectAssets: [asset] }])
    );
    expect(() => validateProjectIntegrations(config, manifests, root)).toThrow(
      'asset is missing'
    );
    expect(() =>
      validateProjectIntegrations(config, [
        ...manifests,
        { id: 'core-sample', projectFiles: [asset.path] },
      ])
    ).toThrow('cannot claim a shared module scaffold');
  }));
