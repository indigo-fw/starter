/** Explicit local packaging only. Run --help before preparing an input job. */
import { runRetainedRuntimePackagingCli } from './indigo/retained-runtime-packaging-cli';

try {
  runRetainedRuntimePackagingCli(process.argv.slice(2), (text) =>
    console.log(text)
  );
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message.slice(0, 4096)
      : 'Retained runtime packaging failed'
  );
  process.exitCode = 1;
}
