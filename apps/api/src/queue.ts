import { PgBoss } from 'pg-boss';
import type postgres from 'postgres';

/**
 * The api's side of the job queue (plan 3.3): it only queues jobs, which the worker runs. A job is
 * inserted in the caller's own transaction, so an event is stored and its job queued together or
 * not at all. The queue's retry policy is the worker's; the api only makes sure the queue exists.
 */
export interface JobQueue {
  send(
    name: string,
    envelope: { requestId: string; payload: object },
    tx: postgres.TransactionSql,
  ): Promise<string | null>;
  stop(): Promise<void>;
}

export async function startJobQueue(
  databaseUrl: string,
  queues: readonly string[],
  options: { pgOptions?: string } = {},
): Promise<JobQueue> {
  const boss = new PgBoss({
    connectionString: databaseUrl,
    schema: 'pgboss',
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    application_name: 'streamerpay-api',
    max: 2,
    ...(options.pgOptions ? { options: options.pgOptions } : {}),
  });
  await boss.start();
  for (const name of queues) {
    if (!(await boss.getQueue(name))) await boss.createQueue(name);
  }
  return {
    send: (name, envelope, tx) =>
      boss.send(name, envelope, {
        db: {
          executeSql: async (text: string, values?: unknown[]) => ({
            rows: await tx.unsafe(text, (values ?? []) as never[]),
          }),
        },
      }),
    stop: () => boss.stop({ graceful: false }),
  };
}
