// @vitest-environment node
import {
  FilesystemPrivateBlobStore,
  MAX_PRIVATE_BLOB_BYTES,
  type PrivateBlobStore,
} from '../private-filesystem';
import { verifyPrivateBlob } from '../private-integrity';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const input = Buffer.from('synthetic-private-content'),
  key = createHash('sha256').update(input).digest('hex'),
  expected = { key, size: input.length };
const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    if (
      path.dirname(path.resolve(directory)) !== path.resolve(tmpdir()) ||
      !path.basename(directory).startsWith('indigo-private-integrity-')
    )
      throw new Error('Unexpected synthetic cleanup path');
    await fs.rm(directory, { recursive: true, force: true });
  }
});
function fixture(chunks: Uint8Array[] = [input], metadata = expected) {
  const cancel = vi.fn(),
    read = vi.fn(async () => {
      let index = 0;
      return {
        ...metadata,
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            const value = chunks[index++];
            if (value !== undefined) controller.enqueue(value);
            else controller.close();
          },
          cancel,
        }),
      };
    });
  return { store: { read }, read, cancel };
}
it('streams exact content without retaining a whole-file copy or depending on stat', async () => {
  const f = fixture([input.subarray(0, 3), input.subarray(3)]);
  expect(await verifyPrivateBlob(f.store, expected)).toEqual(expected);
  expect(f.read).toHaveBeenCalledExactlyOnceWith(key);
  expect(f.cancel).not.toHaveBeenCalled();
});
it.each([
  { ...expected, key: '../secret' },
  { ...expected, key: 'A'.repeat(64) },
  { ...expected, size: 0 },
  { ...expected, size: 1.5 },
  { ...expected, size: MAX_PRIVATE_BLOB_BYTES + 1 },
])(
  'refuses invalid requested metadata %j before storage reads',
  async (value) => {
    const f = fixture();
    await expect(verifyPrivateBlob(f.store, value)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(f.read).not.toHaveBeenCalled();
  }
);
it.each([0, -1, 0.5, 120001])(
  'refuses invalid stream deadline %s before reading',
  async (timeoutMs) => {
    const f = fixture();
    await expect(
      verifyPrivateBlob(f.store, expected, { timeoutMs })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(f.read).not.toHaveBeenCalled();
  }
);
it.each(['key', 'size'] as const)(
  'cancels the stream on returned %s mismatch',
  async (field) => {
    const f = fixture(
      [input],
      field === 'key'
        ? { ...expected, key: '0'.repeat(64) }
        : { ...expected, size: input.length + 1 }
    );
    await expect(verifyPrivateBlob(f.store, expected)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(f.cancel).toHaveBeenCalledOnce();
  }
);
it('rejects same-size corruption and truncation without repairing either', async () => {
  const corrupt = Buffer.from(input);
  corrupt[0] = 0;
  for (const chunks of [[corrupt], [input.subarray(0, -1)]])
    await expect(
      verifyPrivateBlob(fixture(chunks).store, expected)
    ).rejects.toMatchObject({ code: 'CONFLICT' });
});
it('refuses bytes beyond the declared length and cancels rather than draining them', async () => {
  const f = fixture([
    Buffer.concat([input, Buffer.from('extra')]),
    Buffer.from('unread tail'),
  ]);
  await expect(verifyPrivateBlob(f.store, expected)).rejects.toMatchObject({
    code: 'CONFLICT',
  });
  expect(f.cancel).toHaveBeenCalledOnce();
});
it('bounds a stream that makes no byte progress', async () => {
  const cancel = vi.fn(),
    store = {
      read: async () => ({
        ...expected,
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array());
          },
          cancel,
        }),
      }),
    };
  await expect(verifyPrivateBlob(store, expected)).rejects.toMatchObject({
    code: 'CONFLICT',
  });
  expect(cancel).toHaveBeenCalledOnce();
});
it('times out a stalled stream and releases its reader even if backend cancellation rejects', async () => {
  vi.useFakeTimers();
  let body: ReadableStream<Uint8Array> | undefined;
  const cancel = vi.fn(async () => {
      throw new Error('Synthetic cancel failure');
    }),
    store = {
      read: async () => {
        body = new ReadableStream<Uint8Array>({ cancel });
        return { ...expected, body };
      },
    };
  const pending = verifyPrivateBlob(store, expected, { timeoutMs: 10 });
  const refused = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
  await vi.advanceTimersByTimeAsync(10);
  await refused;
  expect(cancel).toHaveBeenCalledOnce();
  expect(body?.locked).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
it('normalizes read failure without hiding it as a successful integrity check', async () => {
  const store: Pick<PrivateBlobStore, 'read'> = {
    read: async () => {
      throw new Error('Synthetic storage unavailable');
    },
  };
  await expect(verifyPrivateBlob(store, expected)).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});
it('snapshots reviewed key and size before any asynchronous backend work', async () => {
  const reviewed = { ...expected },
    f = fixture();
  const store = {
    read: async () => {
      reviewed.key = '0'.repeat(64);
      reviewed.size++;
      return f.store.read();
    },
  };
  expect(await verifyPrivateBlob(store, reviewed)).toEqual(expected);
});
it('checks real filesystem bytes while leaving metadata stat fast and unchanged', async () => {
  const directory = await fs.mkdtemp(
    path.join(tmpdir(), 'indigo-private-integrity-')
  );
  directories.push(directory);
  const store = new FilesystemPrivateBlobStore(directory);
  await store.put(input);
  expect(await verifyPrivateBlob(store, expected)).toEqual(expected);
  const file = path.join(directory, key.slice(0, 2), key),
    corrupt = Buffer.from(input);
  corrupt[0] = 0;
  await fs.writeFile(file, corrupt);
  expect(await store.stat(key)).toEqual(expected);
  await expect(verifyPrivateBlob(store, expected)).rejects.toMatchObject({
    code: 'CONFLICT',
  });
  expect(await fs.readFile(file)).toEqual(corrupt);
});
