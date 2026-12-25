import type { SeenMoney } from '@sp/db';

/**
 * What a creator last saw of their money, for a figure that has risen since then to count up from
 * (design 6.2). A page comes with what the server knows of that, and says what it showed itself. The
 * server keeps it, and the browser nothing (Cookie Notice 4.1, 4.2): what is here goes when the site
 * is closed or loaded again.
 */

/** What this browser tab has shown since then, by the name of whose it is. */
const shown = new Map<string, Partial<SeenMoney>>();
/** What of it the server has not heard. */
let news: Partial<SeenMoney> | null = null;

/** The same amounts give the same text, and an amount in it is text as well. */
const inWords = (seen: Partial<SeenMoney>) =>
  JSON.stringify(seen, (_, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  );

function tell(): void {
  const body = inWords(news ?? {});
  news = null;
  // When it does not get through, the next page counts up from what they saw before. Nothing else.
  void fetch('/dashboard/money/seen', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body,
    keepalive: true,
  }).catch(() => undefined);
}

/**
 * What they saw last. A page that they go back to is as it was, so what this tab has shown since goes
 * before what came with it: nothing is news twice.
 */
export const lastSeen = (handle: string, came: SeenMoney): SeenMoney => ({
  ...came,
  ...shown.get(handle),
});

/** Puts down what is on their screen now. Leave out what is hidden: they did not see it. */
export function saw(handle: string, came: SeenMoney, now: Partial<SeenMoney>): void {
  const before = lastSeen(handle, came);
  if (inWords({ ...before, ...now }) === inWords(before)) return;
  shown.set(handle, { ...shown.get(handle), ...now });
  // The figures and the bar of a page are told together.
  if (news === null) setTimeout(tell);
  news = { ...news, ...now };
}
