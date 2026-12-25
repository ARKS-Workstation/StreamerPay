import { pgBossPolicy, type TransactionalQueue } from '@sp/db';
import { acceptRequestId, type Logger } from '@sp/domain';
import type { PgBoss } from 'pg-boss';

/**
 * One pattern for every job (plan 3.3, 3.8): a job is defined once with its retry policy, its
 * payload travels inside an envelope with the request ID of whatever queued it, and the handler
 * logs with that ID, so a request and the jobs it caused read as one story in the logs.
 */
export interface JobEnvelope<P> {
  requestId: string;
  payload: P;
}

export interface JobContext {
  requestId: string;
  jobId: string;
  /** Attempts before this one (0 on the first run). */
  retryCount: number;
  log: Logger;
  signal: AbortSignal;
}

export interface JobDefinition<P> {
  name: string;
  /** Retries after the first attempt fails. */
  retryLimit: number;
  /** Seconds before the first retry; each later retry waits about twice as long (backoff). */
  retryDelaySeconds: number;
  /** Longest wait between retries, in seconds. */
  retryDelayMaxSeconds?: number;
  /** A run longer than this is failed and retried. */
  expireInSeconds?: number;
  /** A cron expression (UTC) when the job runs on a schedule. */
  cron?: string;
  /** Runs of this job at once in one worker, each taking the next every `pollSeconds`. Default 1. */
  concurrency?: number;
  /** Seconds from the start of one run to that of the next, if it is over by then. Default 2. */
  pollSeconds?: number;
  handler: (payload: P, context: JobContext) => Promise<void>;
}

export const defineJob = <P>(definition: JobDefinition<P>): JobDefinition<P> => definition;

/** Creates each job's queue with its retry policy, schedules it if it has a cron, and starts it. */
export async function registerJobs(
  boss: PgBoss,
  jobs: readonly JobDefinition<never>[],
  log: Logger,
  options: { pollingIntervalSeconds?: number } = {},
): Promise<void> {
  for (const job of jobs) {
    const policy = {
      retryLimit: job.retryLimit,
      retryDelay: job.retryDelaySeconds,
      retryBackoff: true,
      retryDelayMax: job.retryDelayMaxSeconds ?? 3600,
      expireInSeconds: job.expireInSeconds ?? 900,
    };
    // Create if missing, then always apply the policy: another service (the api) may have
    // created the queue with pg-boss's defaults in between.
    if (!(await boss.getQueue(job.name))) await boss.createQueue(job.name, policy);
    await boss.updateQueue(job.name, policy);
    if (job.cron)
      await boss.schedule(
        job.name,
        job.cron,
        // A stable ID per scheduled job, in the form acceptRequestId keeps (plan 3.8).
        { requestId: `schedule.${job.name}`, payload: {} },
        { tz: 'UTC' },
      );
    const work = {
      pollingIntervalSeconds: options.pollingIntervalSeconds ?? job.pollSeconds ?? 2,
      localConcurrency: job.concurrency ?? 1,
    };
    await boss.work<JobEnvelope<never>>(job.name, work, async (batch) => {
      for (const item of batch) {
        const requestId = acceptRequestId(item.data?.requestId);
        const context: JobContext = {
          requestId,
          jobId: item.id,
          retryCount: item.retryCount,
          log: log.child({ requestId, job: job.name, jobId: item.id, retryCount: item.retryCount }),
          signal: item.signal,
        };
        context.log.info('job started');
        try {
          await job.handler(item.data.payload, context);
          context.log.info('job finished');
        } catch (error) {
          context.log.error({ err: error }, 'job failed');
          throw error;
        }
      }
    });
  }
}

/** Queues a job, carrying the request ID of whatever asked for it. */
export function enqueue<P>(
  boss: PgBoss,
  job: JobDefinition<P>,
  payload: P,
  requestId: string,
  options: { singletonKey?: string; startAfterSeconds?: number } = {},
): Promise<string | null> {
  const envelope: JobEnvelope<P> = { requestId: acceptRequestId(requestId), payload };
  return boss.send(job.name, envelope as object, {
    ...(options.singletonKey ? { singletonKey: options.singletonKey } : {}),
    ...(options.startAfterSeconds ? { startAfter: options.startAfterSeconds } : {}),
  });
}

/**
 * Queues jobs inside a caller's transaction (`queueMessage()` in @sp/db), each with its own
 * retry policy, as the api's queue does: the row and its job are written together or not at all.
 */
export function transactionalQueue(
  boss: PgBoss,
  jobs: readonly JobDefinition<never>[],
): TransactionalQueue {
  const policies = new Map(jobs.map((job) => [job.name, pgBossPolicy(job)]));
  return {
    send: (name, envelope, tx, priority = 0) => {
      const policy = policies.get(name);
      if (!policy) throw new Error(`the worker does not queue ${name}`);
      return boss.send(
        name,
        { requestId: acceptRequestId(envelope.requestId), payload: envelope.payload },
        {
          ...policy,
          priority,
          db: {
            executeSql: async (text: string, values?: unknown[]) => ({
              rows: await tx.unsafe(text, (values ?? []) as never[]),
            }),
          },
        },
      );
    },
  };
}
