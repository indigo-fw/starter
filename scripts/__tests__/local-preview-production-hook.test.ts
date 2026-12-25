// @vitest-environment node
import {
  type LocalProductionBuildCapture,
  withLocalApplicationPreview,
} from '../indigo/local-application-preview';
import { expect, it } from 'vitest';

it('refuses malformed production capture hooks before any source or database preparation', async () => {
  await expect(
    withLocalApplicationPreview(
      {
        root: 'not-a-project',
        artifacts: 'not-an-artifact-path',
        mode: 'production',
        afterProductionBuild: true as unknown as LocalProductionBuildCapture,
      },
      async () => undefined
    )
  ).rejects.toThrow('Production build capture must be a function');
});
it('refuses a production capture hook in development instead of silently ignoring it', async () => {
  await expect(
    withLocalApplicationPreview(
      {
        root: 'not-a-project',
        artifacts: 'not-an-artifact-path',
        mode: 'development',
        afterProductionBuild: async () => undefined,
      },
      async () => undefined
    )
  ).rejects.toThrow('Production build capture requires production mode');
});
