/**
 * How a notice names sales (`correction-notices.ts`), apart from everything else in this package: the
 * console says the same in the browser, before the notice goes out.
 */

/** A sale by what its streamer sees of it: what it was of, and the day it was paid. */
export interface NamedSale {
  game: string;
  day: string;
  /** When it was paid, in milliseconds, for the order of the days. */
  at: number;
}

/** So many are named one by one; of more it says how many there were, and from when to when. */
const NAMED_AT_MOST = 6;

const list = (all: readonly string[]): string =>
  all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1) ?? ''}` : (all[0] ?? '');

/** "a sale of Night Shift from Mar 4, 2027": nothing of a buyer, as on the dashboard. */
export function whichSales(sales: readonly NamedSale[]): string {
  const all = [...sales].sort((a, b) => a.at - b.at);
  const [first, last] = [all[0], all.at(-1)];
  if (!first || !last) throw new RangeError('no sale to name');
  if (all.length === 1) return `a sale of ${first.game} from ${first.day}`;
  if (all.length <= NAMED_AT_MOST) {
    return `${all.length} sales: ${list(all.map(({ game, day }) => `${game} from ${day}`))}`;
  }
  const games = list([...new Set(all.map(({ game }) => game))]);
  const when = first.day === last.day ? `from ${first.day}` : `from ${first.day} to ${last.day}`;
  return `${all.length} sales of ${games}, ${when}`;
}
