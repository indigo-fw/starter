import { runMigrationOperatorPackagingCli } from './indigo/migration-operator-packaging-cli';

try {
  runMigrationOperatorPackagingCli(process.argv.slice(2), (text) =>
    console.log(text)
  );
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message.slice(0, 4096)
      : 'Migration operator packaging failed'
  );
  process.exitCode = 1;
}
