import { z } from 'zod';

const connectionSchema = z.object({
  pid: z.number().int().positive().max(2147483647),
  state: z.string().max(64).nullable(),
  wait_event_type: z.string().max(64).nullable(),
  wait_event: z.string().max(128).nullable(),
  blockers: z.array(z.number().int().positive().max(2147483647)).max(32),
  query_hash: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .nullable(),
});
const query = `SELECT pid,state,wait_event_type,wait_event,pg_blocking_pids(pid) AS blockers,md5(query) AS query_hash
FROM pg_stat_activity
WHERE datname=current_database() AND pid<>pg_backend_pid()
ORDER BY pid LIMIT 32`;
interface ProcessState {
  pid: number | null;
  exitCode: number | null;
  signalCode: string | null;
}
interface Diagnostic {
  state: 'captured' | 'unavailable' | 'timeout';
  process: ProcessState;
  connections: z.infer<typeof connectionSchema>[];
}

/** Metadata from the disposable database only; never persist SQL text, values or errors. */
export async function readPreviewStartupDiagnostic(
  read: (statement: string) => PromiseLike<unknown>,
  processState: ProcessState
): Promise<Diagnostic> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const process = {
    pid: processState.pid,
    exitCode: processState.exitCode,
    signalCode: processState.signalCode,
  };
  try {
    return await Promise.race<Diagnostic>([
      Promise.resolve()
        .then(() => read(query))
        .then((rows) => ({
          state: 'captured' as const,
          process,
          connections: z.array(connectionSchema).max(32).parse(rows),
        })),
      new Promise<Diagnostic>((resolve) => {
        timer = setTimeout(
          () => resolve({ state: 'timeout', process, connections: [] }),
          2000
        );
      }),
    ]);
  } catch {
    return { state: 'unavailable', process, connections: [] };
  } finally {
    clearTimeout(timer);
  }
}
