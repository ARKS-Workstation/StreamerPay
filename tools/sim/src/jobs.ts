import type { TransactionalQueue } from '@sp/db';
import type { Logger } from '@sp/domain';

import type { JobDefinition } from '../../../apps/worker/src/jobs';
import { MINUTE, SECOND, type Timeline } from './timeline';

/** A job that no longer tries: what it was, and why. */
export interface GivenUp {
  job: string;
  at: Date;
  error: unknown;
}

export interface Schedule {
  /**
   * Runs at every nth of its times only. What a job of every minute does for a person who waits is
   * nothing here, and a month has 43,200 minutes.
   */
  everyNth?: number;
  /** Asked before each run: whether there can be nothing to do for it. */
  idle?: () => boolean;
}

/** Whether a field of a cron expression holds a value: `*`, `7`, `*` or `4-59` with `/10`. */
function holds(field: string, value: number): boolean {
  const [range = '*', step] = field.split('/');
  const [from, to] = range === '*' ? [0, 59] : range.split('-').map(Number);
  if (from === undefined || value < from || value > (to ?? from)) return false;
  return step === undefined || (value - from) % Number(step) === 0;
}

/** The first time after `after` that a cron expression names, in UTC, as the worker schedules them. */
export function nextTime(cron: string, after: Date): Date {
  const fields = cron.split(' ');
  const [minute = '*', hour = '*', day = '*', month = '*', weekday = '*'] = fields;
  if (fields.length !== 5) throw new Error(`${cron} is no schedule`);
  let at = Math.floor(after.getTime() / MINUTE) * MINUTE;
  for (let tries = 0; tries < 366 * 24 * 60; tries += 1) {
    at += MINUTE;
    const time = new Date(at);
    const named =
      holds(minute, time.getUTCMinutes()) &&
      holds(hour, time.getUTCHours()) &&
      holds(day, time.getUTCDate()) &&
      holds(month, time.getUTCMonth() + 1) &&
      holds(weekday, time.getUTCDay());
    if (named) return time;
  }
  throw new Error(`${cron} never comes`);
}

/**
 * The worker's queue and its timetable, on the simulation's clock. pg-boss lives by the clock of the
 * database, which nobody can wind on, so this stands in for it: the jobs are the real ones, with their
 * own times and their own number of tries.
 */
export class Jobs implements TransactionalQueue {
  readonly givenUp: GivenUp[] = [];
  /**
   * Runs by the name of the job, how many of them failed and were tried again, and what they took of
   * our own time, in milliseconds: at the volume of a month, that is what the worker has to do.
   */
  readonly runs = new Map<string, { runs: number; failed: number; took: number; most: number }>();
  private readonly known = new Map<string, JobDefinition<never>>();
  private made = 0;
  private ended = false;

  constructor(
    private readonly time: Timeline,
    private readonly log: Logger,
    /** Runs each job: here something can go wrong around it that is not its own fault. */
    private readonly around: (job: string, run: () => Promise<void>) => Promise<void> = (_, run) =>
      run(),
  ) {}

  /** A job that others queue. */
  add(job: JobDefinition<never>): void {
    this.known.set(job.name, job);
  }

  /** A job that runs by the clock. */
  schedule(job: JobDefinition<never>, { everyNth = 1, idle }: Schedule = {}): void {
    const { cron } = job;
    if (!cron) throw new Error(`${job.name} runs when somebody queues it`);
    this.add(job);
    this.time.join(this.time.now, async () => {
      while (!this.ended) {
        let next = this.time.now;
        for (let nth = 0; nth < everyNth; nth += 1) next = nextTime(cron, next);
        await this.time.until(next);
        if (this.ended || idle?.()) continue;
        await this.work(job, {}, `schedule.${job.name}`);
      }
    });
  }

  /** Nothing runs by the clock any more; what is queued still does. */
  end(): void {
    this.ended = true;
  }

  /** As the api's queue and the worker's own do: a worker has it a moment later. */
  send(name: string, { requestId, payload }: { requestId: string; payload: object }) {
    return this.later(name, payload, requestId, 1);
  }

  /** Queues a job for a number of seconds from now. */
  async later(name: string, payload: object, requestId: string, seconds: number): Promise<string> {
    const job = this.known.get(name);
    if (!job) throw new Error(`nobody works on ${name}`);
    this.time.join(new Date(this.time.now.getTime() + seconds * SECOND), () =>
      this.work(job, payload, requestId),
    );
    return `job-${this.made}`;
  }

  /** Runs a job, and again after its own waits for as long as it may fail. */
  private async work(job: JobDefinition<never>, payload: object, requestId: string): Promise<void> {
    const jobId = `job-${(this.made += 1)}`;
    const count = this.runs.get(job.name) ?? { runs: 0, failed: 0, took: 0, most: 0 };
    this.runs.set(job.name, count);
    const log = this.log.child({ job: job.name, jobId });
    for (let retryCount = 0; ; retryCount += 1) {
      count.runs += 1;
      const { signal } = new AbortController();
      const context = { requestId, jobId, retryCount, log, signal };
      const began = performance.now();
      const failed = await this.around(job.name, () => job.handler(payload as never, context)).then(
        () => null,
        (error: unknown) => ({ error }),
      );
      const took = performance.now() - began;
      count.took += took;
      count.most = Math.max(count.most, took);
      if (!failed) return;
      const { error } = failed;
      count.failed += 1;
      log.warn({ err: error, retryCount }, 'a job failed');
      if (retryCount >= job.retryLimit) {
        this.givenUp.push({ job: job.name, at: this.time.now, error });
        return;
      }
      const wait = job.retryDelaySeconds * 2 ** retryCount;
      await this.time.wait(Math.min(wait, job.retryDelayMaxSeconds ?? 3600) * SECOND);
    }
  }
}
