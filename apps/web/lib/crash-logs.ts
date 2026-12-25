import { crashLogsEnvironmentSchema, loadEnvironment } from '@sp/config';
import type { CrashLogReader } from '@sp/db';
import { crashLogReader, crashLogsStorage } from '@sp/integrations';

let reader: CrashLogReader | null | undefined;

/**
 * The logs that games send after a crash, for a founder who looks at a case (plan 6.6, 14.1). The
 * key of the web app can only read them; null until there is one.
 */
export function webCrashLogs(): CrashLogReader | null {
  if (reader === undefined) {
    const logs = crashLogsStorage(loadEnvironment(crashLogsEnvironmentSchema));
    reader = logs && crashLogReader(logs);
  }
  return reader;
}
