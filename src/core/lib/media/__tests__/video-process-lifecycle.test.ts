// @vitest-environment node
import { validateGeneratedVideo } from '../validate-generated-video';
import type { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  child: undefined as EventEmitter | undefined,
  directory: '',
  args: [] as string[],
}));
vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    execFile: (
      _file: string,
      args: string[],
      options: {
        cwd: string;
        signal: AbortSignal;
        killSignal: string;
        maxBuffer: number;
      },
      callback: (error: Error | null, stdout: string) => void
    ) => {
      expect(options.killSignal).toBe('SIGKILL');
      expect(options.maxBuffer).toBe(128 * 1024);
      state.directory = options.cwd;
      state.args = args;
      state.child = new EventEmitter();
      options.signal.addEventListener(
        'abort',
        () => callback(new Error('Synthetic abort before exit'), ''),
        { once: true }
      );
      return state.child;
    },
  };
});
it('waits for tool close after abort before deleting the private temporary input', async () => {
  const controller = new AbortController();
  let settled = false;
  const pending = validateGeneratedVideo(
    Buffer.from('0000ftypfake-video'),
    controller.signal
  ).finally(() => {
    settled = true;
  });
  const rejected = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
  await vi.waitFor(() => expect(state.child).toBeDefined());
  expect(state.args).toContain('file');
  expect(state.args).toContain('-enable_drefs');
  expect(state.args).toContain('-use_absolute_path');
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(settled).toBe(false);
  expect((await fs.stat(state.directory)).isDirectory()).toBe(true);
  state.child?.emit('close', null);
  await rejected;
  await expect(fs.stat(state.directory)).rejects.toMatchObject({
    code: 'ENOENT',
  });
});
