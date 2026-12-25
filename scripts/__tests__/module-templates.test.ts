// @vitest-environment node
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import {
  recordReviewedTemplateBases,
  removableModuleMail,
  reviewModuleTemplates,
  scaffoldModuleTemplates,
} from '../indigo/module-templates';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { expect, it } from 'vitest';

function fixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'indigo-template-review-'));
  try {
    run(root);
  } finally {
    const target = resolve(root);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith('indigo-template-review-')
    )
      throw new Error('Unexpected template fixture cleanup path');
    rmSync(target, { recursive: true, force: true });
  }
}
function put(root: string, file: string, content: string | Buffer) {
  const target = join(root, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}
const template = 'src/core-chat/_templates/app/chat/page.tsx';
const target = 'src/app/chat/page.tsx';
function one(root: string) {
  return reviewModuleTemplates(root, 'core-chat').files[0];
}
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  function walk(directory: string, prefix: string) {
    for (const file of readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix + file.name;
      if (file.isDirectory()) walk(join(directory, file.name), relative + '/');
      else
        files[relative] = createHash('sha256')
          .update(readFileSync(join(directory, file.name)))
          .digest('hex');
    }
  }
  walk(root, '');
  return files;
}
it('scaffolds exact text/binary bytes and records only SHA baselines with root email mapping', () =>
  fixture((root) => {
    put(root, template, 'original\r\n');
    put(root, 'src/core-chat/_templates/emails/welcome.html', 'email');
    put(
      root,
      'src/core-chat/_templates/emails-extra/example.ts',
      'ordinary src file'
    );
    put(
      root,
      'src/core-chat/_templates/components/avatar.png',
      Buffer.from([0, 255, 1])
    );
    expect(scaffoldModuleTemplates(root, 'core-chat')).toEqual({
      copied: 4,
      preserved: 0,
      tracked: 4,
    });
    expect(readFileSync(join(root, target), 'utf8')).toBe('original\r\n');
    expect(readFileSync(join(root, 'emails/en/welcome.html'), 'utf8')).toBe(
      'email'
    );
    expect(
      readFileSync(join(root, 'src/emails-extra/example.ts'), 'utf8')
    ).toBe('ordinary src file');
    expect(readFileSync(join(root, 'src/components/avatar.png'))).toEqual(
      Buffer.from([0, 255, 1])
    );
    expect(
      reviewModuleTemplates(root, 'core-chat').files.every(
        (file) => file.state === 'unchanged'
      )
    ).toBe(true);
    expect(
      readFileSync(join(root, '.indigo/template-bases.json'), 'utf8')
    ).not.toContain('original');
  }));
it('preserves an existing custom file without fabricating its installation base', () =>
  fixture((root) => {
    put(root, template, 'upstream');
    put(root, target, 'custom');
    expect(scaffoldModuleTemplates(root, 'core-chat')).toEqual({
      copied: 0,
      preserved: 1,
      tracked: 0,
    });
    expect(one(root)).toMatchObject({
      state: 'untracked_customized',
      baseSha256: null,
    });
    expect(readFileSync(join(root, target), 'utf8')).toBe('custom');
  }));
it('can identify an exact existing upstream copy while preserving it', () =>
  fixture((root) => {
    put(root, template, 'same');
    put(root, target, 'same');
    expect(scaffoldModuleTemplates(root, 'core-chat')).toEqual({
      copied: 0,
      preserved: 1,
      tracked: 1,
    });
    expect(one(root)?.state).toBe('unchanged');
  }));
it('distinguishes upstream-only changes from local customizations and conflicts', () =>
  fixture((root) => {
    put(root, template, 'base');
    scaffoldModuleTemplates(root, 'core-chat');
    put(root, template, 'new upstream');
    expect(one(root)?.state).toBe('upstream_changed');
    put(root, target, 'local custom');
    expect(one(root)?.state).toBe('conflict');
    put(root, template, 'base');
    expect(one(root)?.state).toBe('customized');
  }));
it('review and diff are byte-for-byte read-only, including without a receipt', () =>
  fixture((root) => {
    put(root, template, 'line1\nold\n');
    put(root, target, 'line1\ncustom\n');
    put(root, '.git/HEAD', 'ref: refs/heads/customer\n');
    const before = snapshot(root),
      report = reviewModuleTemplates(root, 'core-chat', { diff: true });
    expect(report).toMatchObject({
      readOnly: true,
      files: [{ state: 'untracked_customized' }],
    });
    expect(report.files[0]?.diff).toContain('-custom');
    expect(report.files[0]?.diff).toContain('+old');
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(join(root, '.indigo'))).toBe(false);
  }));
it('reports removed templates and missing project files without copying or deleting', () =>
  fixture((root) => {
    put(root, template, 'base');
    scaffoldModuleTemplates(root, 'core-chat');
    unlinkSync(join(root, template));
    expect(one(root)?.state).toBe('removed_upstream');
    expect(readFileSync(join(root, target), 'utf8')).toBe('base');
    unlinkSync(join(root, target));
    expect(one(root)?.state).toBe('removed_both');
    put(root, template, 'new');
    expect(one(root)?.state).toBe('missing_project');
  }));
it('does not dump binary or oversized content into a requested diff', () =>
  fixture((root) => {
    put(root, template, Buffer.from([0, 1]));
    put(root, target, Buffer.from([0, 2]));
    expect(
      reviewModuleTemplates(root, 'core-chat', { diff: true }).files[0]
    ).toMatchObject({ diffOmitted: 'binary_or_large' });
    put(root, template, 'x'.repeat(128 * 1024));
    put(root, target, 'y');
    expect(
      reviewModuleTemplates(root, 'core-chat', { diff: true }).files[0]?.diff
    ).toBeUndefined();
  }));
it('requires an exact current review digest before recording a reviewed baseline', () =>
  fixture((root) => {
    put(root, template, 'base');
    scaffoldModuleTemplates(root, 'core-chat');
    put(root, target, 'brand custom');
    put(root, template, 'upstream2');
    const review = reviewModuleTemplates(root, 'core-chat');
    expect(one(root)?.state).toBe('conflict');
    const before = readFileSync(join(root, target));
    expect(
      recordReviewedTemplateBases(root, 'core-chat', review.reviewSha256)
    ).toMatchObject({ projectFilesChanged: false, tracked: 1 });
    expect(one(root)?.state).toBe('customized');
    expect(readFileSync(join(root, target))).toEqual(before);
    expect(() =>
      recordReviewedTemplateBases(root, 'core-chat', review.reviewSha256)
    ).toThrow('review changed');
  }));
it('refuses changed template or project bytes between review and acknowledgement', () =>
  fixture((root) => {
    put(root, template, 'first');
    put(root, target, 'custom');
    const review = reviewModuleTemplates(root, 'core-chat');
    put(root, template, 'second');
    expect(() =>
      recordReviewedTemplateBases(root, 'core-chat', review.reviewSha256)
    ).toThrow('review changed');
    const next = reviewModuleTemplates(root, 'core-chat');
    put(root, target, 'edited');
    expect(() =>
      recordReviewedTemplateBases(root, 'core-chat', next.reviewSha256)
    ).toThrow('review changed');
    expect(existsSync(join(root, '.indigo'))).toBe(false);
  }));
it('retains other module baselines during scaffold and explicit review', () =>
  fixture((root) => {
    put(root, template, 'chat');
    put(root, 'src/core-blog/_templates/app/blog/page.tsx', 'blog');
    scaffoldModuleTemplates(root, 'core-chat');
    scaffoldModuleTemplates(root, 'core-blog');
    const blog = reviewModuleTemplates(root, 'core-blog');
    recordReviewedTemplateBases(
      root,
      'core-chat',
      reviewModuleTemplates(root, 'core-chat').reviewSha256
    );
    expect(reviewModuleTemplates(root, 'core-blog')).toEqual(blog);
  }));
it('refuses a competing scaffold lock without copying project files', () =>
  fixture((root) => {
    put(root, template, 'new');
    put(root, '.indigo/template-bases.lock', 'owned elsewhere');
    expect(() => scaffoldModuleTemplates(root, 'core-chat')).toThrow();
    expect(existsSync(join(root, target))).toBe(false);
    expect(
      readFileSync(join(root, '.indigo/template-bases.lock'), 'utf8')
    ).toBe('owned elsewhere');
  }));
it.each([
  '../core-chat',
  'core-chat/../../outside',
  'CORE-CHAT',
  'core-chat;echo',
  '',
])('refuses an unsafe module ID %s', (id) =>
  fixture((root) => {
    expect(() => reviewModuleTemplates(root, id)).toThrow();
    expect(() => scaffoldModuleTemplates(root, id)).toThrow();
    expect(readdirSync(root)).toEqual([]);
  })
);
it.each(['.env', '.git/config', 'core-payments/secrets.ts'])(
  'refuses reserved or implementation destinations %s before writing',
  (file) =>
    fixture((root) => {
      put(root, 'src/core-chat/_templates/' + file, 'bad');
      expect(() => scaffoldModuleTemplates(root, 'core-chat')).toThrow();
      expect(existsSync(join(root, '.indigo'))).toBe(false);
    })
);
it('rejects malformed and foreign baseline destinations before scaffold', () =>
  fixture((root) => {
    put(root, template, 'safe');
    put(
      root,
      '.indigo/template-bases.json',
      JSON.stringify({
        formatVersion: 1,
        modules: [
          {
            id: 'core-chat',
            files: [
              {
                templatePath: template,
                projectPath: '../escape',
                baseSha256: 'a'.repeat(64),
              },
            ],
          },
        ],
      })
    );
    expect(() => scaffoldModuleTemplates(root, 'core-chat')).toThrow(
      'Foreign template destination'
    );
    expect(existsSync(join(root, target))).toBe(false);
  }));
it('rejects duplicate case-insensitive receipt destinations', () =>
  fixture((root) => {
    put(
      root,
      '.indigo/template-bases.json',
      JSON.stringify({
        formatVersion: 1,
        modules: [
          {
            id: 'core-chat',
            files: [
              {
                templatePath: template,
                projectPath: target,
                baseSha256: 'a'.repeat(64),
              },
              {
                templatePath: template,
                projectPath: target,
                baseSha256: 'b'.repeat(64),
              },
            ],
          },
        ],
      })
    );
    expect(() => reviewModuleTemplates(root, 'core-chat')).toThrow(
      'Duplicate template destination'
    );
  }));
it.each(['source', 'target', 'receipt'])(
  'refuses a %s junction instead of reading/writing outside the root',
  (kind) =>
    fixture((root) =>
      fixture((outside) => {
        put(root, template, 'inside');
        put(outside, 'page.tsx', 'outside');
        const junction =
          kind === 'source'
            ? join(root, 'src/core-chat/_templates/app/chat')
            : kind === 'target'
              ? join(root, 'src/app/chat')
              : join(root, '.indigo');
        expect(resolve(junction).startsWith(resolve(root) + sep)).toBe(true);
        if (existsSync(junction)) rmSync(junction, { recursive: true });
        mkdirSync(dirname(junction), { recursive: true });
        symlinkSync(outside, junction, 'junction');
        const before = snapshot(outside);
        expect(() => reviewModuleTemplates(root, 'core-chat')).toThrow(
          'Unsafe template path'
        );
        expect(() => scaffoldModuleTemplates(root, 'core-chat')).toThrow(
          'Unsafe template path'
        );
        expect(snapshot(outside)).toEqual(before);
        unlinkSync(junction);
      })
    )
);
it('the actual CLI reviews customized pages without Git, database, install or project writes', () =>
  fixture((root) => {
    put(root, template, 'upstream');
    put(root, target, 'custom frontend');
    put(
      root,
      'indigo.config.ts',
      "import chat from './src/core-chat/module.config'; export default [chat];\n"
    );
    put(root, '.git/HEAD', 'do-not-change');
    const before = snapshot(root);
    const cli = resolve(__dirname, '../indigo.ts');
    const result = spawnSync(
      'bun',
      [
        '--no-env-file',
        '--no-install',
        cli,
        'templates',
        'core-chat',
        '--diff',
      ],
      {
        cwd: root,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as {
      readOnly: boolean;
      files: { state: string }[];
    };
    expect(report.readOnly).toBe(true);
    expect(report.files[0]?.state).toBe('untracked_customized');
    expect(snapshot(root)).toEqual(before);
  }));

it.each([
  ['--all'],
  ['--record-reviewed=bad'],
  ['--diff', '--diff'],
  [
    '--record-reviewed=' + 'a'.repeat(64),
    '--record-reviewed=' + 'b'.repeat(64),
  ],
])(
  'the actual CLI refuses ambiguous/unknown arguments %j without writes',
  (...flags) =>
    fixture((root) => {
      put(root, template, 'upstream');
      put(root, target, 'custom frontend');
      put(
        root,
        'indigo.config.ts',
        "import chat from './src/core-chat/module.config'; export default [chat];\n"
      );
      const before = snapshot(root);
      const result = spawnSync(
        'bun',
        [
          '--no-env-file',
          '--no-install',
          resolve(__dirname, '../indigo.ts'),
          'templates',
          'core-chat',
          ...flags,
        ],
        {
          cwd: root,
          env: sourceVerificationEnvironment(process.env),
          encoding: 'utf8',
          timeout: 60_000,
          windowsHide: true,
        }
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Usage: bun run indigo templates');
      expect(snapshot(root)).toEqual(before);
    })
);
it('the actual CLI acknowledges only the reviewed baseline while preserving custom source', () =>
  fixture((root) => {
    put(root, template, 'new upstream');
    put(root, target, 'custom frontend');
    put(
      root,
      'indigo.config.ts',
      "import chat from './src/core-chat/module.config'; export default [chat];\n"
    );
    const review = reviewModuleTemplates(root, 'core-chat');
    const result = spawnSync(
      'bun',
      [
        '--no-env-file',
        '--no-install',
        resolve(__dirname, '../indigo.ts'),
        'templates',
        'core-chat',
        '--record-reviewed=' + review.reviewSha256,
      ],
      {
        cwd: root,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(readFileSync(join(root, target), 'utf8')).toBe('custom frontend');
    expect(one(root)?.state).toBe('customized');
    expect(existsSync(join(root, '.indigo/template-bases.lock'))).toBe(false);
  }));

it('maps localized email templates once while preserving a customized translation', () =>
  fixture((root) => {
    put(root, 'src/core-chat/_templates/emails/answer.html', 'English');
    put(root, 'src/core-chat/_templates/emails/de/answer.html', 'German');
    put(root, 'src/core-chat/_templates/emails/sk/answer.html', 'Slovak');
    put(root, 'emails/sk/answer.html', 'Custom');
    scaffoldModuleTemplates(root, 'core-chat');
    expect(readFileSync(join(root, 'emails/de/answer.html'), 'utf8')).toBe(
      'German'
    );
    expect(readFileSync(join(root, 'emails/en/answer.html'), 'utf8')).toBe(
      'English'
    );
    expect(readFileSync(join(root, 'emails/sk/answer.html'), 'utf8')).toBe(
      'Custom'
    );
    expect(existsSync(join(root, 'emails/en/de'))).toBe(false);
    expect(
      reviewModuleTemplates(root, 'core-chat').files.map(
        (row) => row.projectPath
      )
    ).toContain('emails/de/answer.html');
  }));
it('rejects flat and explicit English templates targeting one file before writing', () =>
  fixture((root) => {
    put(root, 'src/core-chat/_templates/emails/answer.html', 'Legacy');
    put(root, 'src/core-chat/_templates/emails/en/answer.html', 'Conflict');
    expect(() => scaffoldModuleTemplates(root, 'core-chat')).toThrow(
      'colliding'
    );
    expect(existsSync(join(root, 'emails'))).toBe(false);
  }));

it('limits email cleanup to unchanged templates with a recorded installation baseline', () =>
  fixture((root) => {
    const path = 'emails/de/answer.html';
    put(root, 'src/core-chat/_templates/' + path, 'German');
    put(root, path, 'German');
    expect(removableModuleMail(root, 'core-chat', [path])).toEqual([]);
    scaffoldModuleTemplates(root, 'core-chat');
    expect(removableModuleMail(root, 'core-chat', [path])).toEqual([path]);
    put(root, path, 'Custom');
    expect(removableModuleMail(root, 'core-chat', [path])).toEqual([]);
    expect(
      removableModuleMail(root, 'core-chat', ['emails/de/unrelated.html'])
    ).toEqual([]);
  }));

it('keeps old nested language receipts reviewable without adopting a new destination', () =>
  fixture((root) => {
    const current = 'emails/de/answer.html';
    const old = 'emails/en/de/answer.html';
    const original = 'src/core-chat/_templates/' + current;
    const receipt = (projectPath: string) =>
      JSON.stringify({
        formatVersion: 1,
        modules: [
          {
            id: 'core-chat',
            files: [
              {
                templatePath: original,
                projectPath,
                baseSha256: createHash('sha256')
                  .update('Original')
                  .digest('hex'),
              },
            ],
          },
        ],
      });
    put(root, original, 'Original');
    put(root, old, 'Edited old translation');
    put(root, current, 'Local German');
    const file = '.indigo/template-bases.json';
    put(root, file, receipt(old));
    const before = snapshot(root);
    expect(reviewModuleTemplates(root, 'core-chat').files).toMatchObject([
      { projectPath: current, state: 'untracked_customized' },
      { projectPath: old, state: 'removed_upstream' },
    ]);
    expect(removableModuleMail(root, 'core-chat', [old, current])).toEqual([]);
    expect(snapshot(root)).toEqual(before);
    scaffoldModuleTemplates(root, 'core-chat');
    expect(readFileSync(join(root, old), 'utf8')).toBe(
      'Edited old translation'
    );
    expect(readFileSync(join(root, current), 'utf8')).toBe('Local German');
    put(root, file, receipt('emails/en/sk/answer.html'));
    expect(() => reviewModuleTemplates(root, 'core-chat')).toThrow(
      'Foreign template destination'
    );
  }));
