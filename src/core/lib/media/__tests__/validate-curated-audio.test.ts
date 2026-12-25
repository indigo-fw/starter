// @vitest-environment node
import {
  MAX_CURATED_AUDIO_BYTES,
  inspectCuratedAudioProbe,
  normalizeCuratedAudio,
} from '../validate-curated-audio';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';

const run = promisify(execFile);
let root: string;
const inputs = new Map<string, Buffer>();
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'indigo-audio-test-'));
  for (const [kind, codec] of [
    ['m4a', 'aac'],
    ['wav', 'pcm_s16le'],
    ['mp3', 'libmp3lame'],
  ] as const) {
    const target = path.join(root, 'input.' + kind);
    await run(
      process.env.FFMPEG_PATH || 'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-n',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=880:duration=1',
        '-c:a',
        codec,
        '-threads',
        '2',
        '-metadata',
        'title=synthetic private audio metadata',
        target,
      ],
      { timeout: 15000, windowsHide: true }
    );
    inputs.set(kind, await fs.readFile(target));
  }
}, 30000);
afterAll(async () => {
  if (root) {
    if (
      path.dirname(root) !== path.resolve(os.tmpdir()) ||
      !path.basename(root).startsWith('indigo-audio-test-')
    )
      throw new Error('Unsafe fixture directory');
    await fs.rm(root, { recursive: true, force: true });
  }
});
it.each(['m4a', 'wav', 'mp3'])(
  'fully decodes %s into bounded stereo AAC with measured duration and removed metadata',
  async (kind) => {
    const input = inputs.get(kind);
    if (!input) throw new Error('Missing synthetic audio');
    const result = await normalizeCuratedAudio(input);
    expect(result).toMatchObject({ mimeType: 'audio/mp4', extension: 'm4a' });
    expect(result.duration).toBeCloseTo(1, 1);
    expect(result.bytes.length).toBeLessThan(MAX_CURATED_AUDIO_BYTES);
    expect(
      result.bytes.includes(Buffer.from('synthetic private audio metadata'))
    ).toBe(false);
    const target = path.join(root, 'validated-' + kind + '.m4a');
    await fs.writeFile(target, result.bytes, { flag: 'wx' });
    const measured = await run(
      process.env.FFPROBE_PATH || 'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,codec_name,channels,sample_rate:format=duration,format_name',
        '-of',
        'json',
        target,
      ],
      { timeout: 10000, windowsHide: true }
    );
    expect(
      inspectCuratedAudioProbe(
        JSON.parse(measured.stdout) as unknown,
        'mp4',
        true
      ).duration
    ).toBeCloseTo(1, 1);
  }
);
it('rejects oversized, empty, arbitrary and damaged audio without exposing tool output', async () => {
  await expect(
    normalizeCuratedAudio(Buffer.alloc(MAX_CURATED_AUDIO_BYTES + 1))
  ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  await expect(normalizeCuratedAudio(Buffer.alloc(0))).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  await expect(
    normalizeCuratedAudio(Buffer.from('https://example.test/audio.m4a'))
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  const input = inputs.get('m4a');
  if (!input) throw new Error('Missing synthetic audio');
  await expect(
    normalizeCuratedAudio(input.subarray(0, 40))
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      'Curated audio normalization failed; check media-tool availability',
  });
});
it('rejects a video hidden inside an MP4 audio upload', async () => {
  const file = path.join(root, 'video.mp4');
  await run(
    process.env.FFMPEG_PATH || 'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-n',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=16x16:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:duration=1',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      '-threads',
      '2',
      '-shortest',
      file,
    ],
    { timeout: 15000, windowsHide: true }
  );
  await expect(
    normalizeCuratedAudio(await fs.readFile(file))
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});
it('honors cancellation before writing temporary audio', async () => {
  const input = inputs.get('m4a');
  if (!input) throw new Error('Missing synthetic audio');
  await expect(
    normalizeCuratedAudio(input, AbortSignal.abort())
  ).rejects.toMatchObject({ code: 'TIMEOUT' });
});
const probe = {
  streams: [
    {
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      sample_rate: '48000',
    },
  ],
  format: { duration: '1', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
};
it.each([
  { format: { ...probe.format, duration: '301' } },
  { format: { ...probe.format, duration: 'NaN' } },
  { streams: [...probe.streams, ...probe.streams] },
  { streams: [{ ...probe.streams[0], codec_name: 'unsupported' }] },
  { streams: [{ ...probe.streams[0], channels: 8 }] },
  { streams: [{ ...probe.streams[0], sample_rate: '999999' }] },
])('rejects unsafe audio probe metadata %j', (patch) => {
  expect(() =>
    inspectCuratedAudioProbe({ ...probe, ...patch }, 'mp4')
  ).toThrow();
});
