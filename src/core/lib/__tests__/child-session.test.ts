// @vitest-environment node
import {
  createChildSession,
  serveChildSession,
} from '../migration/child-session';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import { expect, it, vi } from 'vitest';

function childFixture() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  return child;
}
const delay = () => new Promise((resolve) => setTimeout(resolve, 15));

it('exchanges sequential messages with an actual owned process and awaits EOF shutdown', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "const r=require('node:readline').createInterface({input:process.stdin});r.on('line',l=>{const m=JSON.parse(l);process.stdout.write(JSON.stringify({id:m.id,result:{echo:m.payload}})+'\\n')});",
    ],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot, NODE_ENV: 'test' },
    }
  );
  const session = createChildSession(child, { maximumMs: 10000 });
  try {
    expect(await session.request({ scope: 'Žofia🙂' })).toEqual({
      echo: { scope: 'Žofia🙂' },
    });
    expect(await session.request({ index: 2 })).toEqual({ echo: { index: 2 } });
  } finally {
    await session.close();
  }
  expect(child.exitCode).toBe(0);
});

it('handles arbitrary UTF-8 chunk boundaries and confirms closure before close resolves', async () => {
  const child = childFixture(),
    session = createChildSession(child);
  const reply = session.request({ index: 0 });
  for (const byte of Buffer.from('{"id":1,"result":"Žofia🙂"}\n'))
    child.stdout.write(Buffer.from([byte]));
  expect(await reply).toBe('Žofia🙂');
  let settled = false;
  const close = session.close().then(() => {
    settled = true;
  });
  await delay();
  expect(settled).toBe(false);
  child.emit('close', 0);
  await close;
});

it.each([
  '{"id":2,"result":{}}\n',
  '{"id":1,"result":{},"extra":true}\n',
  '{"id":1,"refused":true}\n',
  'not-json\n',
  '{"id":1,"result":{}}\n{"id":1,"result":{}}\n',
  '{"id":1,"result":{}}\npartial',
])(
  'poisons invalid replies and keeps awaiting the same handle: %j',
  async (body) => {
    const child = childFixture(),
      session = createChildSession(child);
    let settled = false;
    const reply = session.request({ index: 0 }).then(
      () => {
        throw Error('Unexpected success');
      },
      (error: unknown) => {
        settled = true;
        return error;
      }
    );
    child.stdout.write(body);
    await delay();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    child.emit('close', 1);
    expect(await reply).toMatchObject({
      message: expect.stringContaining('preserve uncertain'),
    });
    await session.close();
  }
);

it('does not treat a successful kill or an error event as confirmed shutdown', async () => {
  const child = childFixture(),
    session = createChildSession(child, { maximumMs: 1 });
  let settled = false;
  const reply = session.request({}).catch(() => {
    settled = true;
  });
  await delay();
  child.emit('error', Error('private secret'));
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(settled).toBe(false);
  child.emit('close', null);
  await reply;
  await session.close();
});

it('refuses an incomplete UTF-8 tail after an otherwise valid reply', async () => {
  const child = childFixture(),
    session = createChildSession(child);
  const reply = session.request({}).catch((error: unknown) => error);
  child.stdout.write(
    Buffer.concat([Buffer.from('{"id":1,"result":{}}\n'), Buffer.from([240])])
  );
  expect(child.kill).toHaveBeenCalledTimes(1);
  child.emit('close', 1);
  expect(await reply).toMatchObject({
    message: expect.stringContaining('session refused'),
  });
  await session.close();
});

it('rejects concurrent commands before either can be acknowledged', async () => {
  const child = childFixture(),
    session = createChildSession(child);
  const first = session.request({}).catch((error: unknown) => error);
  const second = session.request({}).catch((error: unknown) => error);
  child.emit('close', 1);
  expect(await first).toMatchObject({
    message: expect.stringContaining('session refused'),
  });
  expect(await second).toMatchObject({
    message: expect.stringContaining('session refused'),
  });
  await session.close();
});

it.each(['stderr', 'frame', 'total', 'utf8'] as const)(
  'refuses the %s stream boundary',
  async (kind) => {
    const child = childFixture(),
      session = createChildSession(
        child,
        kind === 'frame'
          ? {
              maximumFrameBytes: 64,
              maximumTotalBytes: 128,
            }
          : { maximumFrameBytes: 128, maximumTotalBytes: 64 }
      );
    const reply = session.request({}).catch((error: unknown) => error);
    if (kind === 'stderr') child.stderr.write('private diagnostic');
    if (kind === 'frame') child.stdout.write('x'.repeat(65));
    if (kind === 'total') {
      child.stdout.write(' '.repeat(33));
      child.stdout.write(' '.repeat(33));
    }
    if (kind === 'utf8') child.stdout.write(Buffer.from([255]));
    child.emit('close', 1);
    expect(await reply).toMatchObject({
      message: expect.stringContaining('session refused'),
    });
    await session.close();
  }
);

async function serve(
  body: string | Buffer,
  handle: (payload: unknown) => Promise<unknown>,
  options = {}
) {
  const output: Buffer[] = [],
    dispose = vi.fn(async () => {});
  const promise = serveChildSession({
    readable: Readable.from([
      typeof body === 'string' ? Buffer.from(body) : body,
    ]),
    writable: new Writable({
      write(chunk: Buffer, _encoding, next) {
        output.push(Buffer.from(chunk));
        next();
      },
    }),
    handle,
    dispose,
    limits: options,
  });
  return { promise, dispose, output };
}

it('serves ordered messages sequentially and disposes its owned state', async () => {
  let active = false;
  const handled = vi.fn(async (payload: unknown) => {
    expect(active).toBe(false);
    active = true;
    await delay();
    active = false;
    return { received: payload };
  });
  const value = await serve(
    '{"id":1,"payload":"Žofia🙂"}\n{"id":2,"payload":2}\n',
    handled
  );
  expect(await value.promise).toEqual({ messages: 2 });
  expect(handled).toHaveBeenCalledTimes(2);
  expect(value.dispose).toHaveBeenCalledTimes(1);
  expect(Buffer.concat(value.output).toString()).toContain('Žofia🙂');
});

it.each([
  '{"id":2,"payload":{}}\n',
  '{"id":1,"payload":{},"extra":true}\n',
  '{"id":1}\n',
  '{"id":1,"payload":{}}',
  'not-json\n',
])(
  'refuses malformed input without invoking an operation: %j',
  async (body) => {
    const handle = vi.fn(async () => ({})),
      value = await serve(body, handle);
    await expect(value.promise).rejects.toThrow('session refused');
    expect(handle).not.toHaveBeenCalled();
    expect(value.dispose).toHaveBeenCalledTimes(1);
  }
);

it('redacts an operation failure and executes no later pipelined action', async () => {
  const handle = vi.fn(async () => {
    throw Error('private customer secret');
  });
  const value = await serve(
    '{"id":1,"payload":{}}\n{"id":2,"payload":{}}\n',
    handle
  );
  await expect(value.promise).rejects.toThrow('session refused');
  expect(handle).toHaveBeenCalledTimes(1);
  expect(value.dispose).toHaveBeenCalledTimes(1);
  expect(Buffer.concat(value.output).toString()).toBe(
    '{"id":1,"refused":true}\n'
  );
});

it('enforces a server message limit without executing another operation', async () => {
  const handle = vi.fn(async () => ({}));
  const value = await serve(
    '{"id":1,"payload":{}}\n{"id":2,"payload":{}}\n',
    handle,
    { maximumMessages: 1 }
  );
  await expect(value.promise).rejects.toThrow('session refused');
  expect(handle).toHaveBeenCalledTimes(1);
  expect(value.dispose).toHaveBeenCalledTimes(1);
});

it('rejects a client message limit before sending another command', async () => {
  const child = childFixture(),
    session = createChildSession(child, { maximumMessages: 1 });
  const first = session.request({});
  child.stdout.write('{"id":1,"result":true}\n');
  expect(await first).toBe(true);
  const second = session.request({}).catch((error: unknown) => error);
  expect(child.kill).toHaveBeenCalledTimes(1);
  child.emit('close', 1);
  expect(await second).toMatchObject({
    message: expect.stringContaining('session refused'),
  });
  await session.close();
});

it('decodes server UTF-8 only after a complete frame across arbitrary chunk boundaries', async () => {
  const handle = vi.fn(async (payload: unknown) => payload),
    dispose = vi.fn(async () => {});
  await expect(
    serveChildSession({
      readable: Readable.from(
        [...Buffer.from('{"id":1,"payload":"Žofia🙂"}\n')].map((byte) =>
          Buffer.from([byte])
        )
      ),
      writable: new PassThrough(),
      handle,
      dispose,
    })
  ).resolves.toEqual({ messages: 1 });
  expect(handle).toHaveBeenCalledWith('Žofia🙂');
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('refuses invalid UTF-8 in a complete server frame before an operation', async () => {
  const handle = vi.fn(async () => ({})),
    value = await serve(Buffer.from([255, 10]), handle);
  await expect(value.promise).rejects.toThrow('session refused');
  expect(handle).not.toHaveBeenCalled();
  expect(value.dispose).toHaveBeenCalledTimes(1);
});

it.each(['frame', 'total'] as const)(
  'enforces the server %s byte budget before an operation',
  async (kind) => {
    const handle = vi.fn(async () => ({}));
    const value = await serve(
      'x'.repeat(65),
      handle,
      kind === 'frame' ? { maximumFrameBytes: 64 } : { maximumTotalBytes: 64 }
    );
    await expect(value.promise).rejects.toThrow('session refused');
    expect(handle).not.toHaveBeenCalled();
    expect(value.dispose).toHaveBeenCalledTimes(1);
  }
);

it('awaits an in-flight handler before disposal after its server deadline', async () => {
  let finish: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const handle = vi.fn(async () => {
    await gate;
    return {};
  });
  const value = await serve(
    '{"id":1,"payload":{}}\n{"id":2,"payload":{}}\n',
    handle,
    { maximumMs: 1 }
  );
  await delay();
  expect(value.dispose).not.toHaveBeenCalled();
  finish();
  await expect(value.promise).rejects.toThrow('session refused');
  expect(handle).toHaveBeenCalledTimes(1);
  expect(value.dispose).toHaveBeenCalledTimes(1);
});

it('disposes state for invalid server limits and redacts a disposal failure', async () => {
  const handle = vi.fn(async () => ({})),
    dispose = vi.fn(async () => {
      throw Error('private secret');
    });
  await expect(
    serveChildSession({
      readable: Readable.from([]),
      writable: new PassThrough(),
      handle,
      dispose,
      limits: { maximumMs: 0 },
    })
  ).rejects.toThrow('session refused');
  expect(handle).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('propagates a broken output without another action or unhandled stream error', async () => {
  const handle = vi.fn(async () => ({})),
    dispose = vi.fn(async () => {});
  const value = serveChildSession({
    readable: Readable.from([
      Buffer.from('{"id":1,"payload":{}}\n{"id":2,"payload":{}}\n'),
    ]),
    writable: new Writable({
      write(_chunk, _encoding, next) {
        next(Error('private pipe failure'));
      },
    }),
    handle,
    dispose,
  });
  await expect(value).rejects.toThrow('session refused');
  expect(handle).toHaveBeenCalledTimes(1);
  expect(dispose).toHaveBeenCalledTimes(1);
});
