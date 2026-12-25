// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  project: vi.fn(),
  modules: vi.fn(),
  email: vi.fn(),
  vars: vi.fn(),
  varsSync: vi.fn(),
  cmsSync: vi.fn(),
  sessions: vi.fn(),
}));
vi.mock('@/config/server-init', () => ({ initProjectServer: calls.project }));
vi.mock('@/generated/module-server', () => ({ initModuleDeps: calls.modules }));
vi.mock('@/config/deps/email-deps', () => {
  calls.email();
  return {};
});
vi.mock('@/core/lib/content/vars', () => ({
  preloadContentVars: calls.vars,
  initContentVarsSync: calls.varsSync,
}));
vi.mock('@/core/lib/content/cms-link-sync', () => ({
  initCmsLinkSync: calls.cmsSync,
}));
vi.mock('@/core/lib/auth/session-invalidation', () => ({
  initSessionInvalidationSync: calls.sessions,
}));
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  calls.project.mockResolvedValue(undefined);
  calls.modules.mockResolvedValue(undefined);
  calls.vars.mockResolvedValue(undefined);
  calls.varsSync.mockResolvedValue(undefined);
  calls.cmsSync.mockResolvedValue(undefined);
  calls.sessions.mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
it('rejects initialization when a selected module fails rather than serving a partially initialized application', async () => {
  const failure = new Error('Synthetic selected module initialization failed');
  calls.modules.mockRejectedValueOnce(failure);
  await expect((await import('../instrumentation')).register()).rejects.toBe(
    failure
  );
  expect(calls.project).toHaveBeenCalledTimes(1);
  expect(calls.modules).toHaveBeenCalledTimes(1);
  expect(calls.email).not.toHaveBeenCalled();
  expect(calls.vars).not.toHaveBeenCalled();
  expect(calls.sessions).not.toHaveBeenCalled();
});
it('preserves project privacy setup refusal before optional module initialization', async () => {
  const failure = new Error('Synthetic project privacy setup failed');
  calls.project.mockRejectedValueOnce(failure);
  await expect((await import('../instrumentation')).register()).rejects.toBe(
    failure
  );
  expect(calls.modules).not.toHaveBeenCalled();
  expect(calls.email).not.toHaveBeenCalled();
});
it('continues the existing cache and session synchronization only after selected modules initialized', async () => {
  await (await import('../instrumentation')).register();
  expect(calls.project).toHaveBeenCalledTimes(1);
  expect(calls.modules).toHaveBeenCalledTimes(1);
  expect(calls.email).toHaveBeenCalledTimes(1);
  expect(calls.vars).toHaveBeenCalledTimes(1);
  expect(calls.varsSync).toHaveBeenCalledTimes(1);
  expect(calls.varsSync).toHaveBeenCalledBefore(calls.vars);
  expect(calls.cmsSync).toHaveBeenCalledTimes(1);
  expect(calls.sessions).toHaveBeenCalledTimes(1);
});
it('does not initialize Node-only modules in the Edge runtime', async () => {
  vi.stubEnv('NEXT_RUNTIME', 'edge');
  await (await import('../instrumentation')).register();
  expect(calls.project).not.toHaveBeenCalled();
  expect(calls.modules).not.toHaveBeenCalled();
});

it('starts session checks despite pending optional subscriptions and waits for session setup', async () => {
  const pending = new Promise<void>(() => {});
  calls.varsSync.mockReturnValueOnce(pending);
  calls.cmsSync.mockReturnValueOnce(pending);
  let release: () => void = () => {};
  calls.sessions.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    })
  );
  const finished = vi.fn();
  const startup = (await import('../instrumentation'))
    .register()
    .then(finished);
  await vi.waitFor(() => expect(calls.sessions).toHaveBeenCalledOnce());
  expect(calls.vars).toHaveBeenCalledOnce();
  expect(finished).not.toHaveBeenCalled();
  release();
  await startup;
  expect(finished).toHaveBeenCalledOnce();
});
