// @vitest-environment node
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const fixtures: { root: string; mayClean: boolean }[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    if (!fixture.mayClean) continue;
    const actual = realpathSync(fixture.root);
    if (
      dirname(actual) !== realpathSync(tmpdir()) ||
      !basename(actual).startsWith('indigo-lazy-entry-') ||
      lstatSync(fixture.root).isSymbolicLink()
    )
      throw new Error('Unsafe lazy-entry fixture cleanup');
    rmSync(actual, { recursive: true });
  }
});
it('keeps a lazy external guard dormant at startup and effective when the protected feature loads', () => {
  const fixture = {
    root: realpathSync(
      mkdtempSync(join(realpathSync(tmpdir()), 'indigo-lazy-entry-'))
    ),
    mayClean: true,
  };
  fixtures.push(fixture);
  const source = join(fixture.root, 'source'),
    output = join(fixture.root, 'compiled'),
    held = join(fixture.root, 'source-held');
  mkdirSync(source);
  writeFileSync(
    join(source, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: { 'fixture-fence': '1.0.0' },
    })
  );
  writeFileSync(join(source, 'tsconfig.json'), '{}');
  writeFileSync(
    join(source, 'server.ts'),
    `const protectedPath='./protected';process.stdout.write('entry-ready\\n');if(process.argv.includes('--protected'))await import(protectedPath);`
  );
  writeFileSync(
    join(source, 'protected.ts'),
    `import 'fixture-fence';export const value=1;`
  );
  const tool = pathToFileURL(
    resolve('scripts/indigo/runtime-entry-artifact.ts')
  ).href;
  const runner = join(fixture.root, 'runner.mts');
  writeFileSync(
    runner,
    `
import {captureRuntimeEntryArtifact,materializeRuntimeEntryArtifact} from ${JSON.stringify(tool)};
import fs from 'node:fs';import path from 'node:path';import {spawnSync} from 'node:child_process';
const source=${JSON.stringify(source)},output=${JSON.stringify(output)},held=${JSON.stringify(held)};
const proof=await captureRuntimeEntryArtifact({root:source,profile:{name:'free',modules:['core-base'],omittedModules:['core-chat'],omittedProjectFiles:[]},build:config=>Bun.build(config)});
const receipt=materializeRuntimeEntryArtifact(proof,output);
fs.writeFileSync(path.join(output,'package.json'),JSON.stringify({private:true,type:'module'}),{flag:'wx'});
const guard=path.join(output,'node_modules/fixture-fence');fs.mkdirSync(guard,{recursive:true});
fs.writeFileSync(path.join(guard,'package.json'),JSON.stringify({name:'fixture-fence',version:'1.0.0',main:'index.js'}),{flag:'wx'});
fs.writeFileSync(path.join(guard,'index.js'),'throw new Error("fixture-guard-active");',{flag:'wx'});
process.chdir(${JSON.stringify(fixture.root)});
if(fs.realpathSync(source)!==source || fs.lstatSync(source).isSymbolicLink() || path.dirname(held)!==${JSON.stringify(fixture.root)} || fs.existsSync(held))throw new Error('Unsafe synthetic source hold');
fs.renameSync(source,held);
const run=flags=>spawnSync(process.execPath,['--no-install','run',path.join(output,'server.js'),...flags],{cwd:output,env:process.env,encoding:'utf8',timeout: 60_000,maxBuffer:65536,windowsHide:true});
const startup=run([]);if(startup.error)throw startup.error;
const protectedRun=run(['--protected']);if(protectedRun.error)throw protectedRun.error;
console.log(JSON.stringify({files:receipt.files.length,edges:receipt.compilation.outputImports.length,startup:{code:startup.status,stdout:startup.stdout,stderr:startup.stderr},protectedRun:{code:protectedRun.status,stdout:protectedRun.stdout,stderr:protectedRun.stderr},sourceUnavailable:!fs.existsSync(source),sourceHeld:fs.existsSync(held)}));
`
  );
  const result = spawnSync('bun', ['--no-install', 'run', runner], {
    cwd: source,
    env: sourceVerificationEnvironment(process.env),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 256 * 1024,
  });
  if (result.error) {
    fixture.mayClean = false;
    throw new Error(
      'Lazy-entry child needs process reconciliation; retained ' +
        fixture.root +
        ': ' +
        result.error.message
    );
  }
  expect(result.status, result.stderr).toBe(0);
  const receipt = JSON.parse(result.stdout) as {
    files: number;
    edges: number;
    startup: { code: number; stdout: string; stderr: string };
    protectedRun: { code: number; stderr: string };
    sourceUnavailable: boolean;
    sourceHeld: boolean;
  };
  expect(receipt.files).toBeGreaterThan(1);
  expect(receipt.edges).toBeGreaterThan(0);
  expect(receipt.startup.code, receipt.startup.stderr).toBe(0);
  expect(receipt.startup.stdout).toContain('entry-ready');
  expect(receipt.protectedRun.code).not.toBe(0);
  expect(receipt.protectedRun.stderr).toContain('fixture-guard-active');
  expect(receipt.sourceUnavailable).toBe(true);
  expect(receipt.sourceHeld).toBe(true);
  expect(existsSync(join(output, '.runtime-artifact-incomplete'))).toBe(false);
  expect(readFileSync(join(output, 'server.js'), 'utf8')).not.toContain(
    'import"fixture-fence"'
  );
}, 40000);
