/**
 * The day YouTube counts its quota by (plan 10.2): it begins at midnight Pacific time, winter and
 * summer.
 */

const HOUR = 3_600_000;

const PACIFIC = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** The quota day a moment falls in, such as `2026-12-24`. */
export const quotaDay = (at: Date): string => PACIFIC.format(at);

/** When the quota day after that one begins. */
export function nextQuotaDay(at: Date): Date {
  // Midnight there is on the hour here too, and at most 25 hours away.
  let next = Math.floor(at.getTime() / HOUR) * HOUR + HOUR;
  while (quotaDay(new Date(next)) === quotaDay(at)) next += HOUR;
  return new Date(next);
}
