import { WORKER_STALE_SECONDS } from '@sp/db';

import { requestLogger } from './log';

export type WorkerStatus = 'ok' | 'stale' | 'unavailable';

/** How long one answer is reused, so a public URL cannot drive a query per request. */
const REUSE_MS = 5_000;

/**
 * The worker's health for the uptime check (plan 3.8): the worker serves no HTTP, so its heartbeat
 * row, written every minute, is read here. 200 while the last beat is under
 * WORKER_STALE_SECONDS old; 503 when it is older, missing, or the database cannot be read.
 */
export function workerHealthHandler(
  heartbeatAge: () => Promise<number | null>,
  clock: () => number = () => performance.now(),
): (request: Request) => Promise<Response> {
  let cached: { status: WorkerStatus; at: number } | undefined;
  return async (request) => {
    const log = requestLogger(request.headers);
    if (!cached || clock() - cached.at >= REUSE_MS) {
      let status: WorkerStatus;
      try {
        const age = await heartbeatAge();
        status = age !== null && age < WORKER_STALE_SECONDS ? 'ok' : 'stale';
        if (status === 'stale') log.warn({ age }, 'worker heartbeat stale');
      } catch (error) {
        log.error({ err: error }, 'worker heartbeat unreadable');
        status = 'unavailable';
      }
      cached = { status, at: clock() };
    }
    return Response.json(
      { status: cached.status },
      { status: cached.status === 'ok' ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
    );
  };
}
