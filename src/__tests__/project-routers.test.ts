// @vitest-environment node
import { expect, it } from 'vitest';

import { projectRouters } from '@/config/trpc-routers';
import { moduleRouters } from '@/generated/module-routers';
import { appRouter } from '@/server/routers/_app';

// The compiler already refuses a key of the framework. Module routers are spread, so only this
// check sees a project router that would silently replace one of them.
it('mounts every project router without replacing a module router', () => {
  const project = Object.keys(projectRouters);
  const modules = Object.keys(moduleRouters);
  expect(project.filter((key) => modules.includes(key))).toEqual([]);
  expect(Object.keys(appRouter._def.record)).toEqual(
    expect.arrayContaining([...project, ...modules])
  );
}, 60000);
