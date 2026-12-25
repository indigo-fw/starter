// @vitest-environment node
import { checkLocalDrizzleSchema } from '../indigo/doctor-schema-check';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

function fixture<T>(source: string | undefined, run: (root: string) => T): T {
  const outer = mkdtempSync(join(tmpdir(), 'indigo-doctor-check-')),
    root = join(outer, 'project with spaces');
  mkdirSync(root);
  try {
    if (source !== undefined) {
      const path = join(root, 'node_modules/drizzle-kit/bin.cjs');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source);
    }
    return run(root);
  } finally {
    const target = resolve(outer);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith('indigo-doctor-check-')
    )
      throw new Error('Unexpected doctor fixture cleanup path');
    rmSync(target, { recursive: true, force: true });
  }
}
it('uses the installed local checker without shell interpolation or package downloads', () =>
  fixture(
    "if(process.argv[2]!=='check')process.exit(2);console.log('Schema metadata checked');",
    (root) => {
      expect(checkLocalDrizzleSchema(root)).toEqual({ ok: true });
    }
  ));
it.each([
  [undefined, 'unavailable'],
  ['process.exit(1);', 'failed'],
  ['process.exit(0);', 'empty'],
  ["console.log('Error: synthetic invalid metadata');", 'diagnostic'],
] as const)('does not claim a successful check for %s', (source, reason) =>
  fixture(source, (root) => {
    expect(checkLocalDrizzleSchema(root)).toEqual({ ok: false, reason });
  })
);
it('bounds a hung checker without weakening the schema result', () =>
  fixture('setInterval(()=>{},1000);', (root) => {
    const start = Date.now();
    expect(checkLocalDrizzleSchema(root, 50)).toEqual({
      ok: false,
      reason: 'failed',
    });
    expect(Date.now() - start).toBeLessThan(2000);
  }));
it('rejects an invalid or disabled deadline', () =>
  fixture(undefined, (root) => {
    for (const timeout of [0, -1, 10001, Infinity, NaN])
      expect(() => checkLocalDrizzleSchema(root, timeout)).toThrow(
        'Invalid schema-check deadline'
      );
  }));
