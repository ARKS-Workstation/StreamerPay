import { loadEnvironment, TWITCH_PLAYER_ORIGIN, twitchEnvironmentSchema } from '@sp/config';
import { creatorPageStream } from '@sp/db';
import type postgres from 'postgres';

import { webSql } from './db';
import { webPublicOrigin } from './env';

/**
 * Twitch's player on the page of a streamer who is live (plan 9.9, design 7.3). It loads only
 * after a press on "Play stream" (Cookie and Device Notice 5.3): until then the page neither asks
 * Twitch for anything nor holds an address of the player's that a browser could open by itself.
 */

let origin: string | undefined;

/** Where the player comes from: Twitch, or the UI checks' stand-in. */
export function playerOrigin(): string {
  origin ??= new URL(
    loadEnvironment(twitchEnvironmentSchema).TWITCH_PLAYER_ORIGIN ?? TWITCH_PLAYER_ORIGIN,
  ).origin;
  return origin;
}

/**
 * The player for a channel, on our site: Twitch shows it only inside a page whose domain is the
 * `parent` it was asked for with. It starts by itself, as it is opened by a press.
 */
export function playerUrl(login: string, from = playerOrigin(), site = webPublicOrigin()): string {
  const url = new URL('/', from);
  url.search = new URLSearchParams({
    channel: login,
    parent: new URL(site).hostname,
    autoplay: 'true',
  }).toString();
  return url.href;
}

/** What the policy of a streamer's page opens for: the player's origin while there is a stream. */
export async function creatorPagePlayer(
  handle: string,
  sql: () => postgres.Sql = webSql,
): Promise<string | null> {
  return (await creatorPageStream(sql(), handle)) ? playerOrigin() : null;
}
