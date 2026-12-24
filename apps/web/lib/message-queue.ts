import {
  MESSAGE_SEND_JOB,
  MESSAGE_SEND_POLICY,
  pgBossPolicy,
  type TransactionalQueue,
} from '@sp/db';
import { PgBoss } from 'pg-boss';
import type postgres from 'postgres';

import { webSql } from './db';
import { webLogger } from './log';

export interface MessageQueue extends TransactionalQueue {
  stop(): Promise<void>;
}

/** How pg-boss runs its statements over a connection, or in a transaction, of ours. */
const runningOn = (sql: postgres.Sql | postgres.TransactionSql) => ({
  executeSql: async (text: string, values?: unknown[]) => ({
    rows: await sql.unsafe(text, (values ?? []) as never[]),
  }),
});

/**
 * The web app's side of the job queue (plan 3.3): it only queues messages, which the worker sends,
 * and each in the caller's own transaction, so what a message is about is stored together with its
 * job or not at all. pg-boss runs on the web app's own connections and opens none; it makes no
 * schema and runs no upkeep, which are the worker's.
 */
export async function startMessageQueue(
  sql: postgres.Sql,
  /** Told of errors in pg-boss's own work; Node would stop the web app over one nobody hears. */
  onError: (error: unknown) => void,
): Promise<MessageQueue> {
  const policy = pgBossPolicy(MESSAGE_SEND_POLICY);
  const boss = new PgBoss({
    db: runningOn(sql),
    schema: 'pgboss',
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
  });
  boss.on('error', onError);
  await boss.start();
  // The worker makes its queues when it starts, which may be after the first message.
  if (!(await boss.getQueue(MESSAGE_SEND_JOB))) await boss.createQueue(MESSAGE_SEND_JOB, policy);
  return {
    send: (name, envelope, tx, priority = 0) => {
      if (name !== MESSAGE_SEND_JOB) throw new Error(`the web app does not queue ${name}`);
      return boss.send(name, envelope, { ...policy, priority, db: runningOn(tx) });
    },
    stop: () => boss.stop({ graceful: false }),
  };
}

let queue: Promise<MessageQueue> | undefined;

/** The web app's message queue, started when it is first needed. */
export function webMessageQueue(): Promise<MessageQueue> {
  queue ??= startMessageQueue(webSql(), (error) => {
    webLogger().error({ event: 'queue.error', err: error }, 'job queue error');
  }).catch((error: unknown) => {
    // The next message tries again.
    queue = undefined;
    throw error;
  });
  return queue;
}
