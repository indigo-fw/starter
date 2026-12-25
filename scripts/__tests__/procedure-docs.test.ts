// @vitest-environment node
import { generateProcedureDocs } from '../indigo/procedure-docs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('reads only attached descriptions on mounted procedures, including wrapped commands, merges and aliases', () => {
  const root = mkdtempSync(join(tmpdir(), 'indigo-docs-'));
  const dir = join(root, 'src/server/routers');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '_app.ts'),
      `
      import {groupRouter as mounted} from './group';
      import {projectRouters} from './project';
      export const appRouter=createTRPCRouter({chat:mounted, ...projectRouters});
    `
    );
    writeFileSync(
      join(dir, 'project.ts'),
      `
      import {groupRouter} from './group';
      export const projectRouters={also:groupRouter};
    `
    );
    writeFileSync(
      join(dir, 'group.ts'),
      `
      import {commandsRouter,ignoredRouter} from './commands';
      export const groupRouter=mergeRouters(commandsRouter);
    `
    );
    writeFileSync(
      join(dir, 'commands.ts'),
      `
      import {groupRouter} from './group';
      throw Error("must never load");
      /** Unrelated internal comment */
      const internal='private';
      export const ignoredRouter=createTRPCRouter({/** Not mounted */ hidden: x()});
      export const commandsRouter=createTRPCRouter({
        /** Send one message.
         * @internal no tag text
         */
        send:customerCommand.input(schema).mutation(fn),
        /** Archive the conversation. */
        archive:applyListChange(1),
        /** Less recent */
        /** Use only this block. */
        'read':memberProcedure.query(fn),
        quiet:publicProcedure.query(fn),
        cycle:groupRouter,
      });
    `
    );
    let output = '';
    expect(
      generateProcedureDocs(root, root, [], (_file, text) => {
        output = text;
      })
    ).toBe(6);
    for (const prefix of ['chat', 'also']) {
      expect(output).toContain('"' + prefix + '.send": "Send one message."');
      expect(output).toContain(
        '"' + prefix + '.archive": "Archive the conversation."'
      );
      expect(output).toContain('"' + prefix + '.read": "Use only this block."');
    }
    expect(output).not.toMatch(
      /quiet|hidden|no tag text|internal|private|Less recent|cycle/
    );
  } finally {
    const path = resolve(root);
    if (
      dirname(path) !== resolve(tmpdir()) ||
      !basename(path).startsWith('indigo-docs-')
    )
      throw Error('Unexpected docs fixture path');
    rmSync(path, { recursive: true, force: true });
  }
});
