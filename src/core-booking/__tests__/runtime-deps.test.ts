import { expect, it, vi } from 'vitest';

it('shares the startup readers with a separately bundled dashboard and retains subsequent replacements', async () => {
  const slot = '__indigoBookingDeps';
  const previous = Object.getOwnPropertyDescriptor(globalThis, slot);
  try {
    Reflect.deleteProperty(globalThis, slot);
    const startup = await import('../deps');
    expect(() => startup.getBookingDeps()).toThrow('not configured');
    const unused = (): never => {
      throw Error('No external operations in registry tests');
    };
    const initial = { sendNotification: unused, enqueueTemplateEmail: unused };
    startup.setBookingDeps(initial);
    vi.resetModules();
    const route = await import('../deps');
    expect(route.getBookingDeps).not.toBe(startup.getBookingDeps);
    expect(route.getBookingDeps()).toBe(initial);
    const updated = { ...initial };
    route.setBookingDeps(updated);
    expect(startup.getBookingDeps()).toBe(updated);
  } finally {
    Reflect.deleteProperty(globalThis, slot);
    if (previous) Object.defineProperty(globalThis, slot, previous);
  }
});
