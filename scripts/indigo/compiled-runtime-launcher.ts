/** Source-free custom-server bootstrap. Uses the production build's serialized Next configuration. */
export function compiledRuntimeLauncher(
  target: { platform: string; arch: string } = {
    platform: process.platform,
    arch: process.arch,
  }
): string {
  if (
    !/^[a-z0-9-]{1,32}$/.test(target.platform) ||
    !/^[a-z0-9-]{1,32}$/.test(target.arch)
  )
    throw new Error('Invalid compiled runtime platform');
  return [
    'import { readFileSync } from "node:fs";',
    'import { fileURLToPath } from "node:url";',
    'const root = fileURLToPath(new URL(".", import.meta.url));',
    'process.chdir(root);',
    'if (process.env.NODE_ENV !== "production") throw new Error("Runtime package requires NODE_ENV=production");',
    'const target = ' + JSON.stringify(target) + ';',
    'if (process.platform !== target.platform || process.arch !== target.arch) throw new Error("Compiled runtime platform mismatch");',
    'const raw = readFileSync(new URL("./.next/required-server-files.json", import.meta.url));',
    'if (raw.byteLength > 32 * 1024 * 1024) throw new Error("Packaged Next configuration exceeds limit");',
    'const required = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));',
    'if (required === null || typeof required !== "object" || required.version !== 1 || required.config === null || typeof required.config !== "object" || Array.isArray(required.config) || required.config.distDir !== ".next") throw new Error("Invalid packaged Next configuration");',
    'process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(required.config);',
    'await import("./server.js");',
    '',
  ].join('\n');
}
