import { createSessionStore, recordSighting } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { deviceHash, hashIp, SESSION_COOKIE_NAME } from '@sp/domain';

import type { Chance } from './chance';
import { PAIRS, PLACES, SALES, type Place } from './rates';
import { HOUR } from './timeline';
import type { World } from './world';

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
export async function streamers(world: World, chance: Chance, sales: number): Promise<Streamer[]> {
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
    };
    if (invitedBy && chance.happens(PAIRS.alike)) {
      // One home, or one person: a founder has to look (12.3).
      if (chance.happens(0.7)) streamer.address = invitedBy.address;
      else streamer.device = invitedBy.device;
    }
    if (chance.happens(PAIRS.bankDetails)) await giveBankDetails(world, chance, streamer, nth);
    all.push(streamer);
  }
  return all;
}

/** Where to send their money, without which an inviter's share waits (12.3). Nothing is sent here. */
async function giveBankDetails(
  world: World,
  chance: Chance,
  { creatorId }: SeededStreamer,
  nth: number,
): Promise<void> {
  const account = Array.from({ length: 64 }, () => chance.whole(0, 15).toString(16)).join('');
  await world.sql`
    INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, key_version,
      account_hmac, hmac_key_version, payout_name, country, verified_at, sanctions_checked_at)
    VALUES (${creatorId}, 1, ${Buffer.alloc(48, 5)}, 1, ${account}, 1,
      ${`Simulated Streamer ${nth.toString(36)}`}, 'SE', now(), now())
  `;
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

/** Signs a buyer in, and gives the cookie that their browser has from then on. */
export async function signIn(world: World, { userId }: Buyer): Promise<string> {
  const store = createSessionStore(world.web, { clock: world.clock });
  const { token } = await store.signIn({ userId, method: 'email_code' });
  return `${SESSION_COOKIE_NAME}=${token}`;
}
