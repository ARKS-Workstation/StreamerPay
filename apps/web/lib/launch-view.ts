import { launchMailsPerHour } from '@sp/config';
import type { GameLaunch, LaunchPlatform } from '@sp/db';
import { formatDate, formatMoney, type DateContext } from '@sp/ui/format';

/** A game as the console's Launches page shows it (plan 14.2). */
export interface LaunchRow {
  slug: string;
  title: string;
  status: GameLaunch['status'];
  price: string;
  /** The same in US cents, which goes back with the change. */
  priceCents: string;
  /** Why it cannot go on sale yet; null when it can. */
  missing: string | null;
  /** What it could do without, and is worth knowing before. */
  notes: string[];
  listed: number;
  playtestCopies: number;
  launch: {
    since: string;
    /** "812 of 1,204", of those who are still on the list. */
    told: string;
    /** "392 to go, about 100 an hour"; null once everybody has heard. */
    waiting: string | null;
    leads: number;
  } | null;
}

const PLATFORM: Readonly<Record<LaunchPlatform, string>> = { windows: 'Windows', mac: 'Mac' };
const count = (n: number) => n.toLocaleString('en-US');

export function launchRow(
  { launch, listPriceCents, missingBuilds, keyArt, checkoutOn, ...game }: GameLaunch,
  playtestCopies: number,
  dates: DateContext,
): LaunchRow {
  const { slug, title, status, listed } = game;
  const platforms = missingBuilds.map((platform) => PLATFORM[platform]).join(' and ');
  return {
    ...{ slug, title, status, listed, playtestCopies },
    price: formatMoney(listPriceCents),
    priceCents: listPriceCents.toString(),
    missing: platforms
      ? `Publish a build for ${platforms} to its stable channel first, under Releases.`
      : null,
    notes: [
      ...(checkoutOn ? [] : ['Its checkout is switched off under Kill switches.']),
      ...(keyArt ? [] : ['It has no key art, so the email goes without a picture.']),
    ],
    launch: launch && {
      since: formatDate(launch.at, dates),
      told: `${count(launch.told)} of ${count(launch.told + launch.waiting)}`,
      waiting:
        launch.waiting > 0
          ? `${count(launch.waiting)} to go, about ${count(launchMailsPerHour(listed, launch.mailHours))} an hour`
          : null,
      leads: launch.leads,
    },
  };
}
