import {
  MAX_GENERATED_PCM_BYTES,
  generatedPcmToWav,
  validateGeneratedAudio,
} from '../validate-generated-audio';
import { expect, it } from 'vitest';

it('wraps canonical PCM with measured duration and returns a detached bounded WAV', () => {
  const pcm = Buffer.alloc(48000);
  pcm.writeInt16LE(1234, 0);
  const result = generatedPcmToWav(pcm.toString('base64'));
  expect(result).toMatchObject({
    mimeType: 'audio/wav',
    extension: 'wav',
    duration: 1,
  });
  expect(result.bytes.length).toBe(48044);
  expect(result.bytes.readInt16LE(44)).toBe(1234);
  const copy = validateGeneratedAudio(result.bytes);
  result.bytes.fill(0);
  expect(copy.bytes.toString('ascii', 0, 4)).toBe('RIFF');
});
it('refuses malformed, noncanonical, odd-length and oversized provider PCM', () => {
  for (const input of [
    '',
    'AAAA ',
    'AAAA\n',
    'AAAA=',
    'AA==',
    Buffer.alloc(3).toString('base64'),
    '!bad',
    Buffer.alloc(MAX_GENERATED_PCM_BYTES + 2).toString('base64'),
  ])
    expect(() => generatedPcmToWav(input)).toThrow(
      'Invalid generated PCM audio'
    );
});
it('refuses stereo, another sample rate, wrong sizes, non-PCM and hidden trailing chunks', () => {
  const good = generatedPcmToWav(Buffer.alloc(4800).toString('base64')).bytes;
  const mutations = [
    (bytes: Buffer) => bytes.writeUInt16LE(2, 22),
    (bytes: Buffer) => bytes.writeUInt32LE(16000, 24),
    (bytes: Buffer) => bytes.writeUInt32LE(48000, 4),
    (bytes: Buffer) => bytes.writeUInt16LE(3, 20),
    (bytes: Buffer) => bytes.writeUInt32LE(20, 40),
    (bytes: Buffer) => bytes.writeUInt16LE(8, 34),
    (bytes: Buffer) => bytes.write('JUNK', 36),
  ];
  for (const mutate of mutations) {
    const bad = Buffer.from(good);
    mutate(bad);
    expect(() => validateGeneratedAudio(bad)).toThrow();
  }
  expect(() =>
    validateGeneratedAudio(Buffer.concat([good, Buffer.from('JUNK')]))
  ).toThrow();
  expect(() => validateGeneratedAudio(good.subarray(0, 43))).toThrow();
});
