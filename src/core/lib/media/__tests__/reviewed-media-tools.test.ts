// @vitest-environment node
import {
  type MediaToolFilePlan,
  type ReviewedMediaTools,
  createReviewedMediaToolRunner,
  inspectMediaToolFiles,
  mediaToolFilePlanDigest,
  qualifyMediaToolFiles,
} from '../reviewed-media-tools';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../validate-generated-video', () => ({ runMediaTool: mock.run }));
const parent = path.resolve('.agent-tmp');
let root: string,
  paths: { ffmpeg: string; ffprobe: string },
  plan: MediaToolFilePlan,
  manifest: ReviewedMediaTools;
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
beforeAll(async () => {
  await fs.mkdir(parent, { recursive: true });
  root = await fs.mkdtemp(path.join(parent, 'reviewed-media-tools-test-'));
  paths = {
    ffmpeg: path.join(root, 'ffmpeg.exe'),
    ffprobe: path.join(root, 'ffprobe.exe'),
  };
  await fs.writeFile(paths.ffmpeg, 'synthetic ffmpeg bytes', { flag: 'wx' });
  await fs.writeFile(paths.ffprobe, 'synthetic ffprobe bytes', { flag: 'wx' });
  plan = await inspectMediaToolFiles(paths);
  manifest = {
    ...plan,
    kind: 'reviewed-media-tools',
    executables: plan.executables.map((file) => ({
      ...file,
      versionOutputSha256: hash(file.name + ' version synthetic\n'),
    })),
  };
});
beforeEach(() => {
  mock.run.mockReset();
  mock.run.mockImplementation(async (name: string) => ({
    stdout: name + ' version synthetic\n',
  }));
});
afterAll(async () => {
  if (
    path.dirname(root) !== (await fs.realpath(parent)) ||
    (await fs.realpath(root)) !== root ||
    !path.basename(root).startsWith('reviewed-media-tools-test-')
  )
    throw new Error('Unsafe media tool fixture cleanup');
  await fs.rm(root, { recursive: true, force: true });
});
it('inspects exact bytes without executing either file or resolving PATH', async () => {
  expect(await inspectMediaToolFiles(paths)).toEqual(plan);
  expect(mock.run).not.toHaveBeenCalled();
});
it('qualifies only the independently reviewed complete file plan', async () => {
  expect(
    await qualifyMediaToolFiles(plan, mediaToolFilePlanDigest(plan))
  ).toEqual(manifest);
  expect(
    mock.run.mock.calls.map((call) => [call[0], call[1], call[4]])
  ).toEqual([
    ['ffmpeg', ['-version'], paths.ffmpeg],
    ['ffprobe', ['-version'], paths.ffprobe],
  ]);
});
it('refuses a changed review before executing anything', async () => {
  await expect(
    qualifyMediaToolFiles(plan, 'a'.repeat(64))
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(mock.run).not.toHaveBeenCalled();
});
it('checks both executables before probing the first', async () => {
  const revised = structuredClone(plan);
  const probe = revised.executables[1];
  if (!probe) throw new Error('Missing fixture');
  probe.sha256 = 'a'.repeat(64);
  await expect(
    qualifyMediaToolFiles(revised, mediaToolFilePlanDigest(revised))
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(mock.run).not.toHaveBeenCalled();
});
it('ignores environment fallbacks and snapshots caller arguments and evidence', async () => {
  const value = structuredClone(manifest),
    runner = await createReviewedMediaToolRunner(value);
  mock.run.mockClear();
  const first = value.executables[0];
  if (!first) throw new Error('Missing fixture');
  first.path = path.join(root, 'changed.exe');
  const args = ['-version'],
    pending = runner('ffmpeg', args, AbortSignal.timeout(5000), root);
  args[0] = '-forged';
  await pending;
  expect(mock.run).toHaveBeenCalledExactlyOnceWith(
    'ffmpeg',
    ['-version'],
    expect.any(AbortSignal),
    root,
    paths.ffmpeg
  );
});
it.each([
  'duplicate',
  'wrong-platform',
  'wrong-arch',
  'version-mismatch',
] as const)('refuses %s without granting a runner', async (kind) => {
  const value = structuredClone(manifest),
    first = value.executables[0];
  if (!first) throw new Error('Missing fixture');
  if (kind === 'duplicate') value.executables[1] = { ...first };
  if (kind === 'wrong-platform')
    value.platform = process.platform === 'win32' ? 'linux' : 'win32';
  if (kind === 'wrong-arch')
    value.arch = process.arch === 'x64' ? 'arm64' : 'x64';
  if (kind === 'version-mismatch') first.versionOutputSha256 = 'a'.repeat(64);
  await expect(createReviewedMediaToolRunner(value)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});
it('refuses changed bytes before dispatch without repair', async () => {
  const runner = await createReviewedMediaToolRunner(manifest),
    before = await fs.readFile(paths.ffmpeg);
  await fs.writeFile(paths.ffmpeg, 'synthetic changed bytes');
  mock.run.mockClear();
  try {
    await expect(
      runner('ffmpeg', ['-version'], AbortSignal.timeout(5000))
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mock.run).not.toHaveBeenCalled();
  } finally {
    await fs.writeFile(paths.ffmpeg, before);
  }
});
it('detects executable mutation during command execution', async () => {
  const runner = await createReviewedMediaToolRunner(manifest),
    before = await fs.readFile(paths.ffmpeg);
  mock.run.mockImplementationOnce(async () => {
    await fs.writeFile(paths.ffmpeg, 'synthetic changed during command');
    return { stdout: 'synthetic' };
  });
  try {
    await expect(
      runner('ffmpeg', ['-version'], AbortSignal.timeout(5000))
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  } finally {
    await fs.writeFile(paths.ffmpeg, before);
  }
});
it('refuses unsupported version output', async () => {
  mock.run.mockResolvedValueOnce({ stdout: 'something else' });
  await expect(
    qualifyMediaToolFiles(plan, mediaToolFilePlanDigest(plan))
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
it('refuses linked executable identities without executing them', async () => {
  const linked = path.join(root, 'linked.exe');
  await fs.link(paths.ffmpeg, linked);
  try {
    await expect(inspectMediaToolFiles(paths)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(mock.run).not.toHaveBeenCalled();
  } finally {
    await fs.unlink(linked);
  }
});
it('refuses noncanonical or missing paths without exposing local filenames', async () => {
  const error = await inspectMediaToolFiles({
    ...paths,
    ffmpeg: 'relative-private.exe',
  }).catch((error: unknown) => error);
  expect(error).toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(String(error)).not.toContain('relative-private');
  await expect(
    inspectMediaToolFiles({
      ...paths,
      ffmpeg: path.join(root, 'missing-private.exe'),
    })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
