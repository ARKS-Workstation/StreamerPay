import type { SessionMethod } from '@sp/config';
import { createSessionStore, payoutDetails, recordSighting } from '@sp/db';
import { seedPayoutProfile, seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import {
  deviceHash,
  hashIp,
  listScreener,
  payoutDetailsLink,
  SESSION_COOKIE_NAME,
} from '@sp/domain';

import {
  PAYOUT_DETAILS_CONFIRM_PATH,
  PAYOUT_DETAILS_SAVE_PATH,
  payoutDetailsRoutes,
} from '../../../apps/web/lib/payout-details';
import type { Chance } from './chance';
import { PAIRS, PAYEES, PLACES, SALES, type Place } from './rates';
import { DAY, HOUR, MINUTE } from './timeline';
import { ADDRESS_HEADER, ORIGIN, type World } from './world';

/** A browser and a card, as Stripe and our pages see them. */
export interface Belongings {
  /** The ID in the browser's cookie; null until our checkout has given it one. */
  device: string | null;
  address: string;
  /** Stripe's fingerprint of the card. */
  card: string;
}

export interface Streamer extends SeededStreamer, Belongings {
  device: string;
  /** How much of the coded sales comes from them. */
  weight: number;
  /** They say in this month where to send their money, and not before it. */
  newPayee: boolean;
  /** Their name is like one on the sanctions lists. */
  likeOneListed: boolean;
}

export interface Buyer extends Belongings {
  userId: string;
  email: string;
  place: Place;
  /** The games they have bought, or tried to. */
  games: Set<string>;
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const deviceOf = (chance: Chance): string =>
  Array.from({ length: 22 }, () => LETTERS[chance.whole(0, 63)] ?? 'A').join('');
const addressOf = (chance: Chance): string =>
  `10.${chance.whole(0, 255)}.${chance.whole(0, 255)}.${chance.whole(1, 254)}`;
const cardOf = (chance: Chance): string => `card${chance.whole(1, 2 ** 40).toString(36)}`;

/**
 * The streamers whose codes sell the month's games: a few with many viewers and many with few. Three
 * in ten came through one of the others, who may have been invited too.
 */
export async function streamers(
  world: World,
  chance: Chance,
  { sales, eachOnce }: { sales: number; eachOnce: boolean },
): Promise<Streamer[]> {
  const count = Math.max(SALES.fewestStreamers, Math.round(sales / SALES.perStreamer));
  const all: Streamer[] = [];
  for (let nth = 1; nth <= count; nth += 1) {
    const invitedBy = all.length > 0 && chance.happens(SALES.invited) ? chance.one(all) : null;
    const seeded = await seedStreamer(world.sql, `streamer_${nth}`, invitedBy ? { invitedBy } : {});
    const streamer: Streamer = {
      ...seeded,
      device: deviceOf(chance),
      address: addressOf(chance),
      card: cardOf(chance),
      weight: 1 / nth ** 0.8,
      newPayee: false,
      // On its own, so that the rest of a month is as it was without it.
      likeOneListed:
        chance.apart(`name ${nth}`).happens(PAYEES.likeOneListed) || (eachOnce && nth === 1),
    };
    if (invitedBy && chance.happens(PAIRS.alike)) {
      // One home, or one person: a founder has to look (12.3).
      if (chance.happens(0.7)) streamer.address = invitedBy.address;
      else streamer.device = invitedBy.device;
    }
    if (chance.happens(PAYEES.details) || (eachOnce && nth === 1)) {
      streamer.newPayee = chance.happens(PAYEES.newThisMonth) || (eachOnce && nth === 1);
      if (!streamer.newPayee) await hasBankDetails(world, streamer);
    }
    all.push(streamer);
  }
  return all;
}

/**
 * Stands for the sanctions lists that our bank will name (O8), with a made-up name. What the site has
 * (`SANCTIONED_NAMES`) is empty until then, and has every new name looked up by a founder.
 */
const LISTS = listScreener(['LISTED, Somebody']);
const payeeName = ({ code, likeOneListed }: Streamer): string =>
  `${likeOneListed ? 'Somebody Listed' : 'Simulated'} ${code}`;

/**
 * They said before this month where to send their money, without which an inviter's share waits (12.3),
 * and a founder has checked their name. Nothing is sent here.
 */
async function hasBankDetails(world: World, streamer: Streamer): Promise<void> {
  const checkedAt = new Date();
  await seedPayoutProfile(world.sql, streamer.creatorId, { name: payeeName(streamer), checkedAt });
}

/**
 * A streamer says it on their dashboard, which asks once they have earned something, and opens the link
 * that we email to them (7.4). A founder looks at a name that is like one on the lists.
 */
export async function giveBankDetails(
  world: World,
  chance: Chance,
  streamer: Streamer,
): Promise<void> {
  const { checkout, keys, time, web: sql } = world;
  const { creatorId, address, userId, code } = streamer;
  await time.wait(chance.whole(1, 25 * 24) * HOUR);
  const asked = async () => (await payoutDetails(sql, keys.sealing, creatorId, time.now)).asked;
  while (!(await asked())) await time.wait(DAY);
  const routes = payoutDetailsRoutes(() => ({ ...checkout, keys, screener: LISTS }));
  const cookie = await signIn(world, { userId }, 'twitch');
  const press = async (way: 'save' | 'confirm', path: string, type: string, body: string) => {
    const headers = { cookie, origin: ORIGIN, 'content-type': type, [ADDRESS_HEADER]: address };
    const answer = await routes[way](
      new Request(`${ORIGIN}${path}`, { method: 'POST', headers, body }),
    );
    if (answer.status >= 400) throw new Error(`the page for bank details said ${answer.status}`);
  };
  const accountNumber = `40${code.replace(/\D/g, '').padStart(8, '0')}`;
  const bank = { kind: 'us', routingNumber: '021000021', accountNumber };
  await press(
    ...(['save', PAYOUT_DETAILS_SAVE_PATH, 'application/json'] as const),
    JSON.stringify({ name: payeeName(streamer), country: 'US', bank }),
  );
  await time.wait(chance.whole(2, 600) * MINUTE);
  const [mail] = await world.sql<{ id: string }[]>`
    SELECT message_id AS id FROM payout_profiles WHERE creator_id = ${creatorId}
  `;
  const t = payoutDetailsLink.token(keys.sealing, mail?.id ?? '');
  await press(
    ...(['confirm', PAYOUT_DETAILS_CONFIRM_PATH, 'application/x-www-form-urlencoded'] as const),
    new URLSearchParams({ t }).toString(),
  );
}

/** Each streamer opens their dashboard, which our checks for own purchases go by (plan 13). */
export async function openDashboards(world: World, all: readonly Streamer[]): Promise<void> {
  for (const { userId, device, address } of all) {
    await recordSighting(world.web, {
      ...{ userId, at: world.time.now, deviceHash: deviceHash(device) },
      ip: hashIp(world.keys.ipHash, address),
    });
  }
}

/** The streamer is live for a while around this moment, if they are not already. */
export async function onAir(world: World, { creatorId }: Streamer): Promise<void> {
  const now = world.time.now;
  const [started, ended] = [-1, 3].map((hours) => new Date(now.getTime() + hours * HOUR));
  await world.sql`
    INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, started_at,
      ended_at, evidence)
    SELECT ${creatorId}, 'twitch', ${creatorId}, ${`${creatorId}:${now.getTime()}`}, ${started ?? now},
      ${ended ?? now}, '{}'
    WHERE NOT EXISTS (
      SELECT FROM streams WHERE creator_id = ${creatorId} AND started_at <= ${now} AND ended_at > ${now}
    )
  `;
}

/** Somebody who has never been here. */
export async function newBuyer(
  world: World,
  chance: Chance,
  own: Partial<Belongings> = {},
): Promise<Buyer> {
  const email = `buyer.${(world.buyers += 1)}@buyer.test`;
  const [user] = await world.sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized, created_at)
    VALUES (${email}, ${email}, ${world.time.now}) RETURNING id
  `;
  return {
    userId: user?.id ?? '',
    email,
    device: null,
    address: addressOf(chance),
    card: cardOf(chance),
    place: chance.weighted(PLACES),
    games: new Set(),
    ...own,
  };
}

/** Signs somebody in, and gives the cookie that their browser has from then on. */
export async function signIn(
  world: World,
  { userId }: { userId: string },
  method: SessionMethod = 'email_code',
): Promise<string> {
  const store = createSessionStore(world.web, { clock: world.clock });
  const { token } = await store.signIn({ userId, method });
  return `${SESSION_COOKIE_NAME}=${token}`;
}
