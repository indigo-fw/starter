import { assertSnapshotPath, isModuleMailPath } from './source-snapshot';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const RECEIPT = '.indigo/template-bases.json';
const MAX_FILES = 2048;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const moduleId = z
  .string()
  .max(80)
  .regex(/^core(?:-[a-z0-9]+)*$/);
const fileSchema = z
  .object({
    templatePath: z.string().min(1).max(512),
    projectPath: z.string().min(1).max(512),
    baseSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const receiptSchema = z
  .object({
    formatVersion: z.literal(1),
    modules: z
      .array(
        z
          .object({
            id: moduleId,
            files: z.array(fileSchema).max(MAX_FILES),
          })
          .strict()
      )
      .max(128),
  })
  .strict();
type Receipt = z.infer<typeof receiptSchema>;
type Base = z.infer<typeof fileSchema>;
type Template = Omit<Base, 'baseSha256'> & {
  bytes: Buffer;
  sha256: string;
};
export type TemplateReviewState =
  | 'unchanged'
  | 'customized'
  | 'upstream_changed'
  | 'conflict'
  | 'untracked_equal'
  | 'untracked_customized'
  | 'missing_project'
  | 'removed_upstream'
  | 'removed_both';
export interface TemplateReviewEntry {
  projectPath: string;
  templatePath: string;
  state: TemplateReviewState;
  baseSha256: string | null;
  projectSha256: string | null;
  templateSha256: string | null;
  diff?: string;
  diffOmitted?: 'binary_or_large';
}
const hash = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
function safePath(root: string, file: string): string {
  if (file.length > 512) throw new Error('Template path exceeds limit');
  assertSnapshotPath(file);
  const absoluteRoot = resolve(root);
  if (
    !lstatSync(absoluteRoot).isDirectory() ||
    lstatSync(absoluteRoot).isSymbolicLink()
  )
    throw new Error('Template root must be a real directory');
  let cursor = absoluteRoot;
  const parts = file.split('/');
  for (const [index, part] of parts.entries()) {
    cursor = join(cursor, part);
    try {
      const info = lstatSync(cursor);
      if (
        info.isSymbolicLink() ||
        (index < parts.length - 1 && !info.isDirectory())
      )
        throw new Error('Unsafe template path: ' + file);
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ))
        throw error;
      break;
    }
  }
  return join(absoluteRoot, ...parts);
}
function bytesAt(root: string, file: string): Buffer | null {
  const absolute = safePath(root, file);
  if (!existsSync(absolute)) return null;
  const info = lstatSync(absolute);
  if (!info.isFile() || info.size > MAX_FILE_BYTES)
    throw new Error('Invalid template file: ' + file);
  const bytes = readFileSync(absolute);
  if (bytes.length > MAX_FILE_BYTES)
    throw new Error('Template file grew past limit: ' + file);
  return bytes;
}
function projectPath(templatePath: string, id: string): string {
  const prefix = 'src/' + id + '/_templates/';
  if (!templatePath.startsWith(prefix))
    throw new Error('Foreign template path');
  const suffix = templatePath.slice(prefix.length);
  // Preserve the legacy flat English mapping. Explicit locales already
  // include the destination directory and share its collision checks.
  const result = isModuleMailPath(suffix)
    ? suffix
    : suffix.startsWith('emails/')
      ? 'emails/en/' + suffix.slice(7)
      : 'src/' + suffix;
  assertSnapshotPath(result);
  if (result.startsWith('src/core/') || /^src\/core-[^/]+\//.test(result))
    throw new Error('Templates cannot scaffold module implementation');
  return result;
}
function readReceipt(root: string): Receipt {
  const bytes = bytesAt(root, RECEIPT);
  if (!bytes) return { formatVersion: 1, modules: [] };
  if (bytes.length > 2 * 1024 * 1024)
    throw new Error('Template receipt exceeds limit');
  const receipt = receiptSchema.parse(
    JSON.parse(bytes.toString('utf8')) as unknown
  );
  const moduleIds = new Set<string>(),
    destinations = new Set<string>();
  for (const moduleEntry of receipt.modules) {
    if (moduleIds.has(moduleEntry.id))
      throw new Error('Duplicate template module');
    moduleIds.add(moduleEntry.id);
    for (const file of moduleEntry.files) {
      assertSnapshotPath(file.templatePath);
      const expected = projectPath(file.templatePath, moduleEntry.id);
      // Old installations prepended en/ even for localized mail. Keep that
      // exact receipt as a retired path, never as the new translation's base.
      const legacyNestedMail =
        isModuleMailPath(expected) &&
        file.templatePath ===
          'src/' + moduleEntry.id + '/_templates/' + expected &&
        file.projectPath === 'emails/en/' + expected.slice(7);
      if (file.projectPath !== expected && !legacyNestedMail)
        throw new Error('Foreign template destination');
      const key = moduleEntry.id + ':' + file.projectPath.toLowerCase();
      if (destinations.has(key))
        throw new Error('Duplicate template destination');
      destinations.add(key);
    }
  }
  return receipt;
}
function templates(root: string, id: string): Template[] {
  moduleId.parse(id);
  const prefix = 'src/' + id + '/_templates';
  const base = safePath(root, prefix);
  if (!existsSync(base)) return [];
  const result: Template[] = [],
    destinations = new Set<string>();
  let total = 0,
    directories = 0;
  function walk(directory: string, depth = 0): void {
    if (depth > 64 || ++directories > MAX_FILES)
      throw new Error('Template directories exceed limit');
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name, 'en')
    )) {
      const absolute = join(directory, entry.name);
      const templatePath = relative(resolve(root), absolute)
        .split(sep)
        .join('/');
      safePath(root, templatePath);
      if (entry.isDirectory()) {
        walk(absolute, depth + 1);
        continue;
      }
      const bytes = bytesAt(root, templatePath);
      if (!bytes) throw new Error('Template disappeared during inventory');
      total += bytes.length;
      if (result.length >= MAX_FILES || total > MAX_TOTAL_BYTES)
        throw new Error('Template inventory exceeds limit');
      const target = projectPath(templatePath, id);
      if (destinations.has(target.toLowerCase()))
        throw new Error('Case-colliding template destination');
      destinations.add(target.toLowerCase());
      result.push({
        templatePath,
        projectPath: target,
        bytes,
        sha256: hash(bytes),
      });
    }
  }
  walk(base);
  return result;
}
function textDiff(
  file: string,
  oldBytes: Buffer | null,
  newBytes: Buffer | null
): Pick<TemplateReviewEntry, 'diff' | 'diffOmitted'> {
  const before = oldBytes ?? Buffer.alloc(0),
    after = newBytes ?? Buffer.alloc(0);
  if (before.equals(after)) return {};
  if (
    before.length + after.length > 128 * 1024 ||
    before.includes(0) ||
    after.includes(0)
  )
    return { diffOmitted: 'binary_or_large' };
  let left: string[], right: string[];
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    left = decoder.decode(before).split('\n');
    right = decoder.decode(after).split('\n');
  } catch {
    return { diffOmitted: 'binary_or_large' };
  }
  let start = 0,
    end = 0;
  while (
    start < Math.min(left.length, right.length) &&
    left[start] === right[start]
  )
    start++;
  while (
    end < Math.min(left.length, right.length) - start &&
    left[left.length - 1 - end] === right[right.length - 1 - end]
  )
    end++;
  const prefix = Math.max(0, start - 3),
    suffix = Math.max(0, end - 3);
  const removed = left.slice(prefix, left.length - suffix),
    added = right.slice(prefix, right.length - suffix);
  if (removed.length + added.length > 800)
    return { diffOmitted: 'binary_or_large' };
  return {
    diff:
      [
        '--- project/' + file,
        '+++ template/' + file,
        '@@ -' +
          (prefix + 1) +
          ',' +
          removed.length +
          ' +' +
          (prefix + 1) +
          ',' +
          added.length +
          ' @@',
        ...removed.map((line) => '-' + line),
        ...added.map((line) => '+' + line),
      ].join('\n') + '\n',
  };
}
/** Read-only: missing receipts stay unknown rather than inventing an installation baseline. */
export function reviewModuleTemplates(
  root: string,
  id: string,
  options: {
    diff?: boolean;
  } = {}
) {
  const inventory = templates(root, id),
    receipt = readReceipt(root);
  const bases =
    receipt.modules.find((moduleEntry) => moduleEntry.id === id)?.files ?? [];
  const byPath = new Map(inventory.map((file) => [file.projectPath, file]));
  const baseByPath = new Map(bases.map((file) => [file.projectPath, file]));
  const paths = [...new Set([...byPath.keys(), ...baseByPath.keys()])].sort();
  const files: TemplateReviewEntry[] = paths.map((file) => {
    const template = byPath.get(file),
      base = baseByPath.get(file);
    const project = bytesAt(root, file),
      projectSha256 = project ? hash(project) : null;
    let state: TemplateReviewState;
    if (!template) state = project ? 'removed_upstream' : 'removed_both';
    else if (!project) state = 'missing_project';
    else if (!base)
      state =
        projectSha256 === template.sha256
          ? 'untracked_equal'
          : 'untracked_customized';
    else if (projectSha256 === template.sha256) state = 'unchanged';
    else if (template.sha256 === base.baseSha256) state = 'customized';
    else if (projectSha256 === base.baseSha256) state = 'upstream_changed';
    else state = 'conflict';
    return {
      projectPath: file,
      templatePath:
        template?.templatePath ?? baseByPath.get(file)?.templatePath ?? '',
      state,
      baseSha256: base?.baseSha256 ?? null,
      projectSha256,
      templateSha256: template?.sha256 ?? null,
      ...(options.diff ? textDiff(file, project, template?.bytes ?? null) : {}),
    };
  });
  const reviewSha256 = hash(
    Buffer.from(
      JSON.stringify(
        files.map(({ diff: _diff, diffOmitted: _omitted, ...file }) => file)
      )
    )
  );
  return {
    formatVersion: 1 as const,
    moduleId: id,
    readOnly: true as const,
    reviewSha256,
    files,
  };
}
function saveReceipt(root: string, receipt: Receipt): void {
  receiptSchema.parse(receipt);
  const temporary = safePath(root, '.indigo/template-bases.pending');
  writeFileSync(temporary, JSON.stringify(receipt, null, 2) + '\n', {
    flag: 'wx',
  });
  renameSync(temporary, safePath(root, RECEIPT));
}
/** Explicit acknowledgement records reviewed upstream bytes, never rewrites project files. */
export function recordReviewedTemplateBases(
  root: string,
  id: string,
  expectedReviewSha256: string
) {
  if (!/^[a-f0-9]{64}$/.test(expectedReviewSha256))
    throw new Error('Expected a complete template review digest');
  const review = reviewModuleTemplates(root, id);
  if (review.reviewSha256 !== expectedReviewSha256)
    throw new Error('Template review changed; review it again');
  const directory = safePath(root, '.indigo');
  mkdirSync(directory, { recursive: true });
  const lock = safePath(root, '.indigo/template-bases.lock');
  const handle = openSync(lock, 'wx');
  try {
    const current = reviewModuleTemplates(root, id);
    if (current.reviewSha256 !== expectedReviewSha256)
      throw new Error('Template review changed; review it again');
    const receipt = readReceipt(root);
    const previous =
      receipt.modules.find((moduleEntry) => moduleEntry.id === id)?.files ?? [];
    const bases = new Map(previous.map((file) => [file.projectPath, file]));
    for (const file of current.files) {
      if (file.templateSha256 !== null && file.projectSha256 !== null)
        bases.set(file.projectPath, {
          templatePath: file.templatePath,
          projectPath: file.projectPath,
          baseSha256: file.templateSha256,
        });
    }
    const moduleEntry = {
      id,
      files: [...bases.values()].sort((a, b) =>
        a.projectPath.localeCompare(b.projectPath, 'en')
      ),
    };
    saveReceipt(root, {
      formatVersion: 1,
      modules: [
        ...receipt.modules.filter((entry) => entry.id !== id),
        moduleEntry,
      ].sort((a, b) => a.id.localeCompare(b.id, 'en')),
    });
    return {
      moduleId: id,
      projectFilesChanged: false as const,
      reviewedSha256: expectedReviewSha256,
      tracked: moduleEntry.files.length,
    };
  } finally {
    closeSync(handle);
    unlinkSync(lock);
  }
}
/** Only newly scaffolded or byte-identical files gain a known base; custom files are never adopted. */
export function scaffoldModuleTemplates(root: string, id: string) {
  const inventory = templates(root, id);
  const receipt = readReceipt(root);
  if (inventory.length === 0) return { copied: 0, preserved: 0, tracked: 0 };
  for (const file of inventory) bytesAt(root, file.projectPath);
  const directory = safePath(root, '.indigo');
  mkdirSync(directory, { recursive: true });
  const lock = safePath(root, '.indigo/template-bases.lock');
  const handle = openSync(lock, 'wx');
  let copied = 0,
    preserved = 0;
  try {
    // Re-read under the lock so two module additions cannot lose each other's receipts.
    const currentReceipt = readReceipt(root);
    if (JSON.stringify(receipt) !== JSON.stringify(currentReceipt))
      throw new Error('Template baseline changed during planning');
    const previous = currentReceipt.modules.find(
      (moduleEntry) => moduleEntry.id === id
    );
    const bases = new Map(
      (previous?.files ?? []).map((file) => [file.projectPath, file])
    );
    for (const file of inventory) {
      const target = safePath(root, file.projectPath);
      let project = bytesAt(root, file.projectPath);
      if (!project) {
        mkdirSync(dirname(target), { recursive: true });
        safePath(root, file.projectPath);
        writeFileSync(target, file.bytes, { flag: 'wx' });
        project = file.bytes;
        copied++;
      } else preserved++;
      if (!bases.has(file.projectPath) && hash(project) === file.sha256)
        bases.set(file.projectPath, {
          templatePath: file.templatePath,
          projectPath: file.projectPath,
          baseSha256: file.sha256,
        });
    }
    const moduleEntry = {
      id,
      files: [...bases.values()].sort((a, b) =>
        a.projectPath.localeCompare(b.projectPath, 'en')
      ),
    };
    const next = {
      formatVersion: 1 as const,
      modules: [
        ...currentReceipt.modules.filter((entry) => entry.id !== id),
        moduleEntry,
      ].sort((a, b) => a.id.localeCompare(b.id, 'en')),
    };
    saveReceipt(root, next);
    return { copied, preserved, tracked: moduleEntry.files.length };
  } finally {
    closeSync(handle);
    unlinkSync(lock);
  }
}

/** Only files with an exact recorded installation baseline can be cleaned up.
 * A later module release may supply a different default. Preserve customized
 * or untracked project mail, even when it happens to match that new default.
 */
export function removableModuleMail(
  root: string,
  id: string,
  paths: readonly string[]
) {
  const declared = new Set(paths.filter(isModuleMailPath));
  if (!declared.size) return [];
  return reviewModuleTemplates(root, id)
    .files.filter(
      (row) =>
        declared.has(row.projectPath) &&
        row.baseSha256 !== null &&
        row.baseSha256 === row.projectSha256 &&
        row.templateSha256 !== null
    )
    .map((row) => row.projectPath);
}
