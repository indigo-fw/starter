import { expect, it, vi } from 'vitest';

it('shares the startup readers with a separately bundled dashboard and retains subsequent replacements', async () => {
  const slot = '__indigoSupportDeps';
  const previous = Object.getOwnPropertyDescriptor(globalThis, slot);
  try {
    Reflect.deleteProperty(globalThis, slot);
    const startup = await import('../../deps');
    expect(() => startup.getSupportDeps()).toThrow('not configured');
    const unused = (): never => {
      throw Error('No external operations in registry tests');
    };
    const initial = {
      resolveOrgId: unused,
      createTicketFromChat: unused,
      sendNotification: unused,
      sendOrgNotification: unused,
      broadcastEvent: unused,
      lookupUsers: unused,
      callAI: unused,
      enqueueTemplateEmail: unused,
      getSupportEmail: unused,
    };
    startup.setSupportDeps(initial);
    vi.resetModules();
    const route = await import('../../deps');
    expect(route.getSupportDeps).not.toBe(startup.getSupportDeps);
    expect(route.getSupportDeps()).toBe(initial);
    const updated = { ...initial };
    route.setSupportDeps(updated);
    expect(startup.getSupportDeps()).toBe(updated);
  } finally {
    Reflect.deleteProperty(globalThis, slot);
    if (previous) Object.defineProperty(globalThis, slot, previous);
  }
});
