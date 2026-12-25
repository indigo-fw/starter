import type { RuntimeProjectionFile } from './runtime-trace-projection';
import { assertSnapshotPath } from './source-snapshot';
import { z } from 'zod';

const file = z
  .object({
    path: z.string().min(1).max(2048),
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(128 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
/** Emit an explicit-apply preflight; generating this string never reads files or runs SQL. */
export function migrationOperatorLauncher(input: {
  entrypoint: string;
  files: readonly RuntimeProjectionFile[];
  directories?: readonly string[];
  target: { platform: string; arch: string };
}): string {
  assertSnapshotPath(input.entrypoint);
  if (
    !['migrate.js', 'src/scripts/migrate.js'].includes(input.entrypoint) ||
    input.files.length < 1 ||
    input.files.length > 100000 ||
    !/^[a-z0-9-]{1,32}$/.test(input.target.platform) ||
    !/^[a-z0-9-]{1,32}$/.test(input.target.arch)
  )
    throw new Error('Invalid migration operator launcher inputs');
  const folded = new Set<string>();
  let bytes = 0;
  const files = input.files.map((value) => {
    const f = file.parse(value);
    assertSnapshotPath(f.path);
    if (
      folded.has(f.path.toLowerCase()) ||
      f.path.toLowerCase() === 'migrate.mjs' ||
      f.path
        .split('/')
        .some(
          (part) =>
            part.startsWith('.env') ||
            [
              '.aws',
              '.ssh',
              '.agents',
              '.claude',
              '.codex',
              '.private-storage',
              'private-storage',
              'uploads',
              '.runtime-operator-incomplete',
            ].includes(part)
        )
    )
      throw new Error('Unsafe migration operator payload');
    folded.add(f.path.toLowerCase());
    if ((bytes += f.bytes) > 2 * 1024 * 1024 * 1024)
      throw new Error('Migration operator byte limit exceeded');
    return f;
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const directories = [...(input.directories ?? [])].sort();
  if (directories.length > 10000)
    throw new Error('Too many migration trace directories');
  for (const directory of directories) {
    assertSnapshotPath(directory);
    if (
      folded.has(directory.toLowerCase()) ||
      directory.toLowerCase() === 'migrate.mjs'
    )
      throw new Error('Invalid migration trace directory');
    folded.add(directory.toLowerCase());
  }
  if (!files.some((file) => file.path === input.entrypoint))
    throw new Error('Compiled migration entry absent from preflight');
  return [
    'import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,readdirSync,realpathSync} from "node:fs";',
    'import {createHash} from "node:crypto";',
    'import {dirname,join,resolve} from "node:path";',
    'import {fileURLToPath} from "node:url";',
    'const args=process.argv.slice(2);',
    'if(args.length===1&&args[0]==="--help"){console.log("Usage: bun --no-env-file --no-install migrate.mjs --apply. Uses the explicitly configured DATABASE_URL. No SQL runs for help.");}else{',
    'if(args.length!==1||args[0]!=="--apply")throw new Error("Explicit --apply is required; use --help");',
    'if(process.env.NODE_ENV!=="production")throw new Error("Migration operator requires NODE_ENV=production");',
    'const target=' +
      JSON.stringify({
        platform: input.target.platform,
        arch: input.target.arch,
      }) +
      ';',
    'if(process.platform!==target.platform||process.arch!==target.arch)throw new Error("Migration operator platform mismatch");',
    'const root=resolve(fileURLToPath(new URL(".",import.meta.url)));',
    'const canonical=p=>{const s=lstatSync(p);if(!s.isDirectory()||s.isSymbolicLink()||realpathSync(p)!==p)throw new Error("Redirected migration operator directory");};canonical(root);',
    'const expected=' + JSON.stringify(files) + ';',
    'const stamp=s=>[s.dev,s.ino,s.size,s.mode,s.mtimeMs,s.ctimeMs].join(":");',
    'for(const f of expected){let cursor=root;const parts=f.path.split("/");for(const part of parts.slice(0,-1)){cursor=join(cursor,part);canonical(cursor);}const p=join(root,f.path),s=lstatSync(p);if(!s.isFile()||s.isSymbolicLink()||realpathSync(p)!==p||s.size!==f.bytes)throw new Error("Invalid migration operator payload: "+f.path);const fd=openSync(p,constants.O_RDONLY|(constants.O_NOFOLLOW??0));try{if(stamp(fstatSync(fd))!==stamp(s))throw new Error("Migration operator input changed");const b=readFileSync(fd);if(b.length!==f.bytes||createHash("sha256").update(b).digest("hex")!==f.sha256||stamp(fstatSync(fd))!==stamp(s)||stamp(lstatSync(p))!==stamp(s)||realpathSync(p)!==p)throw new Error("Migration operator payload hash or identity changed: "+f.path);}finally{closeSync(fd);}}',
    'const directories=' + JSON.stringify(directories) + ';',
    'const payload=new Set(["migrate.mjs",...expected.map(f=>f.path)]),folders=new Set([""]);',
    'function includeParents(p){let dir="";for(const part of p.split("/").slice(0,-1)){dir=dir?dir+"/"+part:part;folders.add(dir);}}',
    'for(const p of payload)includeParents(p);for(const d of directories)includeParents(d+"/file");',
    'let visited=0;function inspect(local,depth){if(++visited>200000||depth>128)throw new Error("Migration inventory limit exceeded");const p=join(root,local);canonical(p);folders.delete(local);for(const name of readdirSync(p)){const item=local?local+"/"+name:name;if(folders.has(item))inspect(item,depth+1);else if(!payload.delete(item))throw new Error("Unexpected migration operator payload");}}',
    'inspect("",0);if(payload.size||folders.size)throw new Error("Incomplete migration operator inventory");',
    'process.chdir(root);',
    'await import(new URL(' +
      JSON.stringify('./' + input.entrypoint) +
      ',import.meta.url).href);',
    '}',
    '',
  ].join('\n');
}
