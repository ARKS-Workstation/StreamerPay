import { dropForgottenLog, forgottenLogs } from '@sp/db';
import type { ObjectStorage } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

export interface CrashLogOptions {
  sql: postgres.Sql;
  logs: Pick<ObjectStorage, 'delete'>;
  clock?: () => Date;
  signal?: AbortSignal;
}

/** Deletes the logs of deleted accounts, and says how many. One that fails does not stop the rest. */
export async function deleteForgottenLogs({
  sql,
  logs,
  clock = () => new Date(),
  signal,
}: CrashLogOptions): Promise<number> {
  const failures: unknown[] = [];
  let deleted = 0;
  for (const key of await forgottenLogs(sql, { now: clock() })) {
    if (signal?.aborted) break;
    try {
      await logs.delete(key);
      await dropForgottenLog(sql, key);
      deleted += 1;
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'crash logs of deleted accounts are still there');
  }
  return deleted;
}

/**
 * Somebody who deletes their account has their crash logs deleted with it (Privacy Policy 23.1,
 * 23.2). The bucket's own rule would only do it 90 days after they came. At 37 minutes past each
 * hour.
 */
export const crashLogDeleteJob = (sql: postgres.Sql, logs: CrashLogOptions['logs']) =>
  defineJob<Record<string, never>>({
    name: 'crash-log-delete',
    cron: '37 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 300,
    handler: async (_payload, { log, signal }) => {
      const deleted = await deleteForgottenLogs({ sql, logs, signal });
      if (deleted > 0) log.info({ deleted }, 'deleted the crash logs of deleted accounts');
    },
  });
