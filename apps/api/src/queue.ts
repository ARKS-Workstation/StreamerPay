import { pgConnection, type pgBossPolicy } from '@sp/db';
import { PgBoss } from 'pg-boss';
import type postgres from 'postgres';

/**
 * The api's side of the job queue (plan 3.3): it only queues jobs, which the worker runs. A job is
 * inserted in the caller's own transaction, so an event is stored and its job queued together or
 * not at all. Each job carries its queue's retry policy (shared with the worker through @sp/db),
 * so it holds even for jobs queued before the worker first registered the queue.
 */
export interface JobQueue {
  send(
    name: string,
    envelope: { requestId: string; payload: object },
    tx: postgres.TransactionSql,
  ): Promise<string | null>;
  stop(): Promise<void>;
}

export type QueuePolicy = ReturnType<typeof pgBossPolicy>;

export async function startJobQueue(
  databaseUrl: string,
  queues: readonly { name: string; policy: QueuePolicy }[],
  options: {
    pgOptions?: string;
    /** The cluster's CA certificate: with it, the server is verified against it (@sp/db tls). */
    ca?: string;
    /**
     * Connection errors pg-boss reports (a database restart, a dropped pooled connection). Without
     * a listener Node would treat them as uncaught and stop the whole api; with one, the api keeps
     * serving and pg-boss reconnects.
     */
    onError: (error: unknown) => void;
  },
): Promise<JobQueue> {
  const boss = new PgBoss({
    ...pgConnection(databaseUrl, options.ca),
    schema: 'pgboss',
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    application_name: 'streamerpay-api',
    max: 2,
    ...(options.pgOptions ? { options: options.pgOptions } : {}),
  });
  boss.on('error', options.onError);
  await boss.start();
  const policies = new Map<string, QueuePolicy>();
  for (const { name, policy } of queues) {
    if (!(await boss.getQueue(name))) await boss.createQueue(name, policy);
    policies.set(name, policy);
  }
  return {
    send: (name, envelope, tx) => {
      const policy = policies.get(name);
      if (!policy) throw new Error(`the api does not queue ${name}`);
      return boss.send(name, envelope, {
        ...policy,
        db: {
          executeSql: async (text: string, values?: unknown[]) => ({
            rows: await tx.unsafe(text, (values ?? []) as never[]),
          }),
        },
      });
    },
    stop: () => boss.stop({ graceful: false }),
  };
}
