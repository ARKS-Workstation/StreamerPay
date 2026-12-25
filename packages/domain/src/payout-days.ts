/**
 * When payouts happen (plan 7.2, P8; Creator Terms 15.1 and 15.9). Days are in UTC, and a working day
 * is one from Monday to Friday: which of them our bank keeps as holidays, nobody has told us.
 */

const DAY_MS = 86_400_000;

const startOfDay = (at: Date): Date =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));

export const isWorkingDay = (at: Date): boolean => at.getUTCDay() % 6 !== 0;

/** The month that a batch prepared at this moment pays, as `payout_batches.period`: '2027-02-01'. */
export const payoutPeriod = (at: Date): string => `${at.toISOString().slice(0, 7)}-01`;

/** The day on which the batch of a month is prepared: its first working day. */
export function payoutDay(period: string): Date {
  let day = new Date(`${period}T00:00:00Z`);
  while (!isWorkingDay(day)) day = new Date(day.getTime() + DAY_MS);
  return day;
}

/**
 * The next day on which a batch is prepared. This month's, unless `newest`, the month of the last batch,
 * says that it has had its own: on its first working day, or on the next one when it is late. Otherwise
 * next month's.
 */
export function nextPayoutDay(now: Date, newest?: string): Date {
  const period = payoutPeriod(now);
  if (!(newest && newest >= period)) {
    const first = payoutDay(period);
    let day = startOfDay(now);
    while (!isWorkingDay(day)) day = new Date(day.getTime() + DAY_MS);
    if (day <= first) return first;
    if (payoutPeriod(day) === period) return day;
  }
  return payoutDay(
    payoutPeriod(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))),
  );
}

/** The first batch of a day is drafted at 6:00 UTC (`payout-draft` in the worker). */
const DRAFTED_AT_MS = 6 * 3_600_000;

/** The day on which the first batch is prepared that can take what is free from `at` on. */
export function payoutDayAfter(at: Date): Date {
  const period = payoutPeriod(at);
  const day = payoutDay(period);
  return at.getTime() <= day.getTime() + DRAFTED_AT_MS ? day : nextPayoutDay(at, period);
}

/** The working day that is `days` working days after the day of `from`. */
export function addWorkingDays(from: Date, days: number): Date {
  let day = startOfDay(from);
  for (let left = days; left > 0;) {
    day = new Date(day.getTime() + DAY_MS);
    if (isWorkingDay(day)) left -= 1;
  }
  return day;
}

/** How many working days have begun since the day of `from`. */
export function workingDaysSince(from: Date, now: Date): number {
  let days = 0;
  for (
    let day = startOfDay(from).getTime() + DAY_MS;
    day <= startOfDay(now).getTime();
    day += DAY_MS
  ) {
    if (isWorkingDay(new Date(day))) days += 1;
  }
  return days;
}
