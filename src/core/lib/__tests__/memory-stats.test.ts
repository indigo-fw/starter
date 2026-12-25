import { registerMemoryStat as registerOfflineCounter } from '../infra/memory-counters';
import { getMemorySnapshot, registerMemoryStat } from '../infra/memory-stats';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('getMemorySnapshot', () => {
  it('observes counters registered without loading the heap monitor', () => {
    registerOfflineCounter('offlineMemoryTest', () => 17);
    expect(getMemorySnapshot().counters.offlineMemoryTest).toBe(17);
    registerMemoryStat('offlineMemoryTest', () => 22);
    expect(getMemorySnapshot().counters.offlineMemoryTest).toBe(22);
  });

  it('reports process memory plus registered counters', () => {
    registerMemoryStat('memoryStatsTestCounter', () => 42);
    const snap = getMemorySnapshot();
    expect(snap.rssMb).toBeGreaterThan(0);
    expect(Number.isFinite(snap.heapUsedMb)).toBe(true);
    expect(snap.counters.memoryStatsTestCounter).toBe(42);
  });

  it('only carries JSC heap fields when the runtime provides them', () => {
    const snap = getMemorySnapshot();
    const isBun =
      typeof (process.versions as { bun?: string }).bun === 'string';
    if (isBun && snap.jscHeapMb !== undefined) {
      expect(snap.jscHeapMb).toBeGreaterThan(0);
    } else if (!isBun) {
      // Under Node the lazy `bun:jsc` import must fail silently, not leak NaN.
      expect(snap.jscHeapMb).toBeUndefined();
    }
  });

  it('never uses the heap statistics that stop the process', () => {
    const code = readFileSync('src/core/lib/infra/memory-stats.ts', 'utf8');
    expect(code).not.toMatch(/\.heapStats/);
  });

  it('a throwing provider does not break the snapshot', () => {
    registerMemoryStat('memoryStatsBroken', () => {
      throw new Error('nope');
    });
    expect(() => getMemorySnapshot()).not.toThrow();
    expect(getMemorySnapshot().counters.memoryStatsBroken).toBeUndefined();
  });
});
