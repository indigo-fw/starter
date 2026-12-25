/** Static audit entrypoint; no runtime, migration or deployment. */
import { runRuntimeArtifactCli } from './indigo/runtime-artifact-cli';

try {
  runRuntimeArtifactCli(process.argv.slice(2), (message) =>
    console.log(message)
  );
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message.slice(0, 4096)
      : 'Artifact inspection failed'
  );
  process.exitCode = 1;
}
