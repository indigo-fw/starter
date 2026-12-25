import { expect, it, vi } from 'vitest';

it('shares gated declarations with a separately loaded module instance', async () => {
  const first = await import('@/core/lib/module/gated-features');
  const release = first.declareGatedFeature('synthetic.shared-key');
  try {
    vi.resetModules();
    const second = await import('@/core/lib/module/gated-features');
    expect(second).not.toBe(first);
    expect(second.isGatedFeature('synthetic.shared-key')).toBe(true);
  } finally {
    release();
  }
  expect(first.isGatedFeature('synthetic.shared-key')).toBe(false);
});
