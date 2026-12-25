// @vitest-environment node
import {
  ensureVideoTools,
  inspectVideoProbe,
  validateGeneratedVideo,
} from '../validate-generated-video';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

const run = promisify(execFile);
let root: string, mp4: Buffer, webm: Buffer;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-video-test-'));
  const executable = process.env.FFMPEG_PATH || 'ffmpeg';
  for (const kind of ['mp4', 'webm']) {
    await run(
      executable,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-n',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=160x120:d=1:r=25',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=880:duration=1',
        '-c:a',
        kind === 'mp4' ? 'aac' : 'libopus',
        '-shortest',
        '-c:v',
        kind === 'mp4' ? 'libx264' : 'libvpx-vp9',
        '-threads',
        '2',
        '-pix_fmt',
        'yuv420p',
        '-metadata',
        'title=synthetic private metadata',
        ...(kind === 'mp4' ? ['-movflags', '+faststart'] : []),
        path.join(root, 'input.' + kind),
      ],
      { timeout: 15_000, windowsHide: true }
    );
  }
  mp4 = await fs.readFile(path.join(root, 'input.mp4'));
  webm = await fs.readFile(path.join(root, 'input.webm'));
}, 30_000);
afterAll(async () => {
  if (root) {
    if (
      path.dirname(root) !== path.resolve(os.tmpdir()) ||
      !path.basename(root).startsWith('indigo-video-test-')
    )
      throw new Error('Unsafe fixture root');
    await fs.rm(root, { recursive: true, force: true });
  }
});
afterEach(() => vi.unstubAllEnvs());
it.each(['mp4', 'webm'] as const)(
  'fully decodes and remuxes %s with measured metadata and removed tags',
  async (kind) => {
    const output = await validateGeneratedVideo(kind === 'mp4' ? mp4 : webm);
    expect(output).toMatchObject({
      mimeType: 'video/' + kind,
      extension: kind,
      width: 160,
      height: 120,
    });
    expect(output.duration).toBeCloseTo(1, 1);
    expect(
      output.bytes.includes(Buffer.from('synthetic private metadata'))
    ).toBe(false);
    await fs.writeFile(path.join(root, 'validated.' + kind), output.bytes);
    const result = await run(
      process.env.FFPROBE_PATH || 'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-count_frames',
        '-show_entries',
        'stream=nb_read_frames',
        '-of',
        'json',
        path.join(root, 'validated.' + kind),
      ],
      { timeout: 10_000, windowsHide: true }
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      streams: [{ nb_read_frames: '25' }],
    });
    const audio = await run(
      process.env.FFPROBE_PATH || 'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_name,channels',
        '-of',
        'json',
        path.join(root, 'validated.' + kind),
      ],
      { timeout: 10_000, windowsHide: true }
    );
    expect(JSON.parse(audio.stdout)).toMatchObject({
      streams: [{ codec_name: kind === 'mp4' ? 'aac' : 'opus', channels: 1 }],
    });
  },
  30_000
);
it('rejects corrupt containers and playlist/HTML before publication', async () => {
  for (const bytes of [
    Buffer.from('#EXTM3U\nhttp://127.0.0.1/'),
    Buffer.from('<html>'),
    Buffer.from('0000ftypnot-a-video'),
    mp4.subarray(0, Math.floor(mp4.length / 2)),
  ])
    await expect(validateGeneratedVideo(bytes)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
});
it('honors cancellation before invoking tools', async () => {
  const c = new AbortController();
  c.abort();
  await expect(validateGeneratedVideo(mp4, c.signal)).rejects.toMatchObject({
    code: 'TIMEOUT',
  });
});
it('fails closed on unavailable tools and redacts their path', async () => {
  vi.stubEnv('FFPROBE_PATH', path.join(root, 'missing-private-executable'));
  const error = await validateGeneratedVideo(mp4).catch((e: unknown) => e);
  expect(error).toMatchObject({ code: 'BAD_REQUEST' });
  expect(String(error)).not.toContain(root);
});
const valid = {
  streams: [
    {
      codec_type: 'video',
      codec_name: 'h264',
      width: 160,
      height: 120,
      avg_frame_rate: '25/1',
    },
  ],
  format: { duration: '1', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
};
it.each([
  { ...valid, format: { ...valid.format, duration: '301' } },
  { ...valid, format: { ...valid.format, duration: 'NaN' } },
  { ...valid, streams: [{ ...valid.streams[0], width: 8192 }] },
  { ...valid, streams: [{ ...valid.streams[0], avg_frame_rate: '121/1' }] },
  { ...valid, streams: [{ ...valid.streams[0], codec_name: 'png' }] },
  {
    ...valid,
    streams: [{ ...valid.streams[0], disposition: { attached_pic: 1 } }],
  },
  {
    ...valid,
    streams: [
      ...valid.streams,
      { codec_type: 'attachment', codec_name: 'unknown' },
    ],
  },
  {
    ...valid,
    streams: [
      ...valid.streams,
      {
        codec_type: 'audio',
        codec_name: 'aac',
        channels: -1,
        sample_rate: 'NaN',
      },
    ],
  },
])('rejects incompatible/oversized stream metadata', (value) =>
  expect(() => inspectVideoProbe(value, 'mp4')).toThrow()
);

it('checks runtime tool availability before paid dispatch', async () => {
  await expect(ensureVideoTools()).resolves.toBeUndefined();
  vi.stubEnv('FFPROBE_PATH', path.join(root, 'missing-executable'));
  await expect(ensureVideoTools()).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});
