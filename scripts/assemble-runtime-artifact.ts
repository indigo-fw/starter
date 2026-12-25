/** Explicit static copy/audit only. Never builds, starts, installs or deploys. */
import { runRuntimeArtifactAssemblyCli } from './indigo/runtime-artifact-assembly-cli';

try {
  runRuntimeArtifactAssemblyCli(process.argv.slice(2), (message) =>
    console.log(message)
  );
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message.slice(0, 4096)
      : 'Runtime artifact assembly failed'
  );
  process.exitCode = 1;
}
