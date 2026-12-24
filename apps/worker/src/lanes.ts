/**
 * Working through rows that each need a call to an outside service (plan 3.3): several at a time,
 * for as long as a run may take, and no further once the service itself is what fails.
 */

const MINUTE = 60_000;

/** The wait after the nth failed try: a minute, doubling to an hour. */
export const backoffMs = (attempts: number): number =>
  Math.min(2 ** Math.min(attempts, 10), 60) * MINUTE;

/** Calls made to a service at once. */
const LANES = 5;

/** Failures in a row after which a run stops: whatever is wrong is not about one row. */
const MAX_STREAK = 3;

export interface LaneWork<Row> {
  /** Does what there is to do about one row. */
  work: (row: Row) => Promise<unknown>;
  /** Told of each row whose work threw, to write it down. */
  failed: (row: Row, error: unknown) => Promise<void>;
  /** Whether an error ends the run at once. */
  ends?: (error: unknown) => boolean;
  /** Nothing new is started after this long. */
  budgetMs: number;
  signal?: AbortSignal | undefined;
}

/** Works through `rows` in their order. What a run does not reach is still due at the next. */
export async function inLanes<Row>(
  rows: readonly Row[],
  { work, failed, ends, budgetMs, signal }: LaneWork<Row>,
): Promise<void> {
  const deadline = performance.now() + budgetMs;
  const left = [...rows];
  let stopped = false;
  let streak = 0;
  const lane = async (): Promise<void> => {
    while (!stopped && streak < MAX_STREAK && !signal?.aborted && performance.now() < deadline) {
      const row = left.shift();
      if (row === undefined) return;
      try {
        await work(row);
        streak = 0;
      } catch (error) {
        if (ends?.(error)) stopped = true;
        else streak += 1;
        await failed(row, error);
      }
    }
  };
  await Promise.all(Array.from({ length: LANES }, lane));
}
