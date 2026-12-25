// @vitest-environment node
import { sealAuthenticatedStream } from '../migration/authenticated-stream';
import { createDecipheriv, createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { isUint8Array } from 'node:util/types';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const key = () => Buffer.alloc(32, 7);
async function* chunks(...values: Uint8Array[]) {
  yield* values;
}
function collector() {
  const values: Buffer[] = [];
  const output = new Writable({
    write(value: Buffer, _encoding, done) {
      values.push(Buffer.from(value));
      done();
    },
  });
  return { output, values };
}
describe('authenticated streaming bytes', () => {
  it('authenticates complete binary data and binds its context without modifying the caller key', async () => {
    const sink = collector(),
      secret = key(),
      original = Buffer.from(secret),
      plain = Buffer.from('Synthetic binary \0 UTF-8 🙂');
    const manifest = await sealAuthenticatedStream({
      source: chunks(plain.subarray(0, 3), plain.subarray(3)),
      output: sink.output,
      key: secret,
      context: 'fixture',
      maximumBytes: plain.length,
    });
    const ciphertext = Buffer.concat(sink.values),
      decrypt = createDecipheriv(
        'aes-256-gcm',
        secret,
        Buffer.from(manifest.iv, 'hex')
      );
    decrypt.setAAD(Buffer.from('fixture'));
    decrypt.setAuthTag(Buffer.from(manifest.tag, 'hex'));
    expect(
      Buffer.concat([decrypt.update(ciphertext), decrypt.final()])
    ).toEqual(plain);
    expect(manifest.plaintextSha256).toBe(
      createHash('sha256').update(plain).digest('hex')
    );
    expect(manifest.ciphertextSha256).toBe(
      createHash('sha256').update(ciphertext).digest('hex')
    );
    expect(secret).toEqual(original);
    expect(Object.isFrozen(manifest)).toBe(true);
    const wrong = createDecipheriv(
      'aes-256-gcm',
      secret,
      Buffer.from(manifest.iv, 'hex')
    );
    wrong.setAAD(Buffer.from('foreign'));
    wrong.setAuthTag(Buffer.from(manifest.tag, 'hex'));
    wrong.update(ciphertext);
    expect(() => wrong.final()).toThrow();
  });
  it('streams more than 32 MiB through a slow bounded sink without collecting the archive', async () => {
    let bytes = 0,
      produced = 0;
    const cipherHash = createHash('sha256'),
      block = Buffer.alloc(1024 * 1024, 5);
    const output = new Writable({
      highWaterMark: 1,
      write(value: Buffer, _encoding, done) {
        bytes += value.length;
        cipherHash.update(value);
        setImmediate(done);
      },
    });
    async function* source() {
      for (let i = 0; i < 40; i++) {
        produced++;
        yield block;
      }
    }
    const manifest = await sealAuthenticatedStream({
      source: source(),
      output,
      key: key(),
      context: 'large-fixture',
      maximumBytes: 40 * block.length,
    });
    expect(produced).toBe(40);
    expect(bytes).toBe(40 * block.length);
    expect(manifest.ciphertextBytes).toBe(bytes);
    expect(manifest.ciphertextSha256).toBe(cipherHash.digest('hex'));
  });
  it('accepts genuine byte views from another realm and rejects non-byte producer values', async () => {
    const view: unknown = runInNewContext('new Uint8Array([1, 2, 3])');
    if (!isUint8Array(view)) throw Error('Foreign byte fixture missing');
    const sink = collector();
    expect(
      (
        await sealAuthenticatedStream({
          source: chunks(view),
          output: sink.output,
          key: key(),
          context: 'realm',
          maximumBytes: 3,
        })
      ).plaintextBytes
    ).toBe(3);
    const refused = collector();
    await expect(
      Reflect.apply(sealAuthenticatedStream, undefined, [
        {
          source: (async function* () {
            yield 'private non-byte value';
          })(),
          output: refused.output,
          key: key(),
          context: 'invalid',
          maximumBytes: 30,
        },
      ])
    ).rejects.toThrow('Complete bounded');
    expect(refused.values.reduce((sum, value) => sum + value.length, 0)).toBe(
      0
    );
  });
  it('detaches producer buffers and captures its key before asynchronous work', async () => {
    const secret = key(),
      original = Buffer.from(secret),
      shared = Buffer.alloc(3, 1),
      sink = collector();
    async function* source() {
      yield shared;
      shared.fill(2);
      secret.fill(0);
      yield shared;
      shared.fill(3);
    }
    const manifest = await sealAuthenticatedStream({
      source: source(),
      output: sink.output,
      key: secret,
      context: 'mutation',
      maximumBytes: 6,
    });
    const decrypt = createDecipheriv(
      'aes-256-gcm',
      original,
      Buffer.from(manifest.iv, 'hex')
    );
    decrypt.setAAD(Buffer.from('mutation'));
    decrypt.setAuthTag(Buffer.from(manifest.tag, 'hex'));
    expect(
      Buffer.concat([
        decrypt.update(Buffer.concat(sink.values)),
        decrypt.final(),
      ])
    ).toEqual(Buffer.from([1, 1, 1, 2, 2, 2]));
  });
  it('refuses overflow, oversized chunks and empty input without returning a partial manifest', async () => {
    for (const [source, limit] of [
      [chunks(Buffer.alloc(4), Buffer.alloc(1)), 4],
      [chunks(Buffer.alloc(2 * 1024 ** 2 + 1)), 3 * 1024 ** 2],
      [chunks(), 1],
    ] as const) {
      const sink = collector();
      await expect(
        sealAuthenticatedStream({
          source,
          output: sink.output,
          key: key(),
          context: 'bounds',
          maximumBytes: limit,
        })
      ).rejects.toThrow('Complete bounded');
    }
  });
  it('closes the producer and output on upstream failure and redacts its error', async () => {
    let returned = false;
    const sink = collector();
    async function* source() {
      try {
        yield Buffer.from('partial');
        throw Error('secret producer detail');
      } finally {
        returned = true;
      }
    }
    await expect(
      sealAuthenticatedStream({
        source: source(),
        output: sink.output,
        key: key(),
        context: 'failure',
        maximumBytes: 32,
      })
    ).rejects.toThrow('Complete bounded');
    expect(returned).toBe(true);
    expect(sink.output.destroyed).toBe(true);
  });
  it('stops iteration when the destination fails or the caller aborts', async () => {
    for (const abort of [false, true]) {
      let returned = false;
      const controller = new AbortController();
      const output = new Writable({
        write(_value, _encoding, done) {
          if (abort) {
            controller.abort();
            done();
          } else done(Error('secret destination detail'));
        },
      });
      async function* source() {
        try {
          for (let i = 0; i < 100; i++) yield Buffer.alloc(1024);
        } finally {
          returned = true;
        }
      }
      await expect(
        sealAuthenticatedStream({
          source: source(),
          output,
          key: key(),
          context: 'failure',
          maximumBytes: 102400,
          signal: controller.signal,
        })
      ).rejects.toThrow('Complete bounded');
      expect(returned).toBe(true);
      expect(output.destroyed).toBe(true);
    }
  });
  it('refuses invalid contracts before consuming the producer', async () => {
    for (const override of [
      { key: Buffer.alloc(31) },
      { maximumBytes: 0 },
      { maximumBytes: 17 * 1024 ** 3 },
      { context: '🙂'.repeat(100) },
      {
        output: new Writable({
          objectMode: true,
          write(_value, _encoding, done) {
            done();
          },
        }),
      },
    ]) {
      let consumed = false;
      async function* source() {
        consumed = true;
        yield Buffer.from('unused');
      }
      const sink = collector();
      await expect(
        sealAuthenticatedStream({
          source: source(),
          output: sink.output,
          key: key(),
          context: 'validation',
          maximumBytes: 10,
          ...override,
        })
      ).rejects.toThrow();
      expect(consumed).toBe(false);
    }
  });
});
