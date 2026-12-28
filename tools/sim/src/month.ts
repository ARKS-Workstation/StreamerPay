import { Chance } from './chance';
import { Founders } from './founders';
import { Letters } from './letters';
import { giveBankDetails, openDashboards, streamers, type Streamer } from './people';
import { queueWeeks, type QueueWeeks } from './queue-weeks';
import { SALES } from './rates';
import { reconcile, type Reconciliation } from './reconcile';
import { anyStory, EACH_ONCE, Stories, type Story, type Tally } from './stories';
import { DAY, HOUR } from './timeline';
import { World } from './world';

/** People buy for so many days. */
export const MONTH_DAYS = 30;
/**
 * And it takes so many more until everything that they began has ended: a refund window of 14 days, the
 * four weeks at most that a dispute takes here, and a founder's Monday after that.
 */
export const DAYS_AFTER = 36;

export interface MonthOptions {
  /** An empty database, as its owner: it is filled, and nobody else may use it. */
  databaseUrl: string;
  /** How many people pay for a game, at least. */
  sales: number;
  seed: number;
  /** The first day, at midnight UTC. After today: rows that the database dates itself come first. */
  from: Date;
  /**
   * One of each thing that can happen comes with the others, so that a small month has them all. Not in
   * a month that is to show how often things happen.
   */
  eachOnce: boolean;
  /** From which level on the services' own log lines are written; none unless said. */
  logLevel?: string;
  /** Told after each day how far it is: of the days, and of the payments. */
  progress?: (done: { day: number; days: number; payments: number }) => void;
}

export interface MonthResult {
  tally: Tally;
  world: World;
  streamers: readonly Streamer[];
  books: Reconciliation;
  /** What came to the founders in it. */
  queue: QueueWeeks;
}

/** The hours of the day in which people buy, by their weight: evenings in America and in Europe. */
const HOURS = [9, 7, 5, 4, 3, 2, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 9, 11, 13, 14, 14, 13, 12, 11];

/** When everybody comes, the first one first, and what they do. */
function arrivals({ sales, from, eachOnce }: MonthOptions, chance: Chance) {
  const said = eachOnce ? EACH_ONCE.slice(0, sales) : [];
  const stories: Story[] = [...said];
  for (let nth = said.length; nth < sales; nth += 1) stories.push(anyStory(chance));
  for (let nth = Math.round(sales * SALES.leave); nth > 0; nth -= 1)
    stories.push({ kind: 'leaves' });
  return stories
    .map((story) => {
      const hour = chance.weighted(HOURS.map((weight, one) => [one, weight] as const));
      const at = chance.whole(0, MONTH_DAYS - 1) * DAY + hour * HOUR + chance.whole(0, HOUR - 1);
      return { story, at: new Date(from.getTime() + at) };
    })
    .sort((one, other) => one.at.getTime() - other.at.getTime());
}

/**
 * Runs a month of sales and everything that comes of them, through the checkout, the webhook and the
 * jobs as they are, and then compares the books with Stripe's. The caller closes the world.
 */
export async function runMonth(options: MonthOptions): Promise<MonthResult> {
  const { databaseUrl, from, seed, logLevel } = options;
  const chance = new Chance(seed);
  const world = await World.open({
    ...{ databaseUrl, start: from, chance },
    ...(logLevel ? { logLevel } : {}),
  });
  try {
    const { time, jobs } = world;
    const all = await streamers(world, chance.apart('streamers'), options);
    await openDashboards(world, all);
    const founders = await Founders.join(world, chance);

    const letters = await Letters.open(world, chance);
    const stories = new Stories(world, all, founders, letters);
    for (const one of all.filter(({ newPayee }) => newPayee)) {
      time.join(time.now, async () => {
        await giveBankDetails(world, chance.apart(`payee ${one.code}`), one);
        stories.count('gives bank details');
      });
    }
    const coming = arrivals(options, chance.apart('arrivals'));
    time.join(time.now, async () => {
      for (const [nth, { story, at }] of coming.entries()) {
        await time.until(at);
        time.join(at, () => stories.play(story, chance.apart(`buyer ${nth}`)));
      }
    });
    const days = MONTH_DAYS + DAYS_AFTER;
    time.join(time.now, async () => {
      for (let day = 1; day <= days; day += 1) {
        // A wave of emails to leads each week (11.2), and what they answer in the days after. The last
        // one is as much smaller as its week is shorter.
        if (day <= MONTH_DAYS && day % 7 === 1) letters.wave(Math.min(7, MONTH_DAYS + 1 - day));
        await time.wait(DAY);
        // Whoever is sought by their browser or network is seen there again (13: within 30 days).
        if (day % 14 === 0) await openDashboards(world, all);
        options.progress?.({ day, days, payments: stories.tally.get('payments') ?? 0 });
      }
    });
    await time.run(new Date(from.getTime() + days * DAY));
    founders.stop();
    jobs.end();
    const books = await reconcile(world);
    const queue = await queueWeeks(world.sql, { from, days: MONTH_DAYS });
    const tally = new Map([...stories.tally, ...letters.count]);
    return { tally, world, streamers: all, books, queue };
  } catch (error) {
    await world.close();
    throw error;
  }
}
