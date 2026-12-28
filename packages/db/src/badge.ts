import { BADGE_EVENTS_AT_ONCE, BADGE_OPACITY } from '@sp/config';
import type postgres from 'postgres';

import type { badgeSettings as badgeTable } from './schema/game';

/**
 * The in-game badge (plan 9.6, T38, P15; design 8.4). A creator copy shows its streamer's code in a
 * corner of the screen. If they like, its border flashes when somebody buys with that code. For
 * that it reads `sale_events`, which say nothing of a price, a country or a buyer (AT-37).
 */
type Sql = postgres.Sql | postgres.TransactionSql;
type Row = typeof badgeTable.$inferSelect;

/** What a streamer sets about their badge, for all games. */
export interface BadgeSettings {
  enabled: boolean;
  /** Null until they pick one: each game then uses its own. */
  corner: Row['corner'];
  size: Row['size'];
  /** Of the panel, in percent. */
  opacity: number;
  saleFlash: boolean;
}

/** The settings of a streamer who has changed none. */
export const BADGE_DEFAULTS: Readonly<BadgeSettings> = {
  enabled: true,
  corner: null,
  size: 'M',
  opacity: BADGE_OPACITY.default,
  saleFlash: false,
};

/** What a streamer set about their badge, or the defaults. */
export async function badgeSettings(sql: Sql, creatorId: string): Promise<BadgeSettings> {
  const [row] = await sql<BadgeSettings[]>`
    SELECT enabled, corner, size, opacity, sale_flash AS "saleFlash" FROM badge_settings
    WHERE creator_id = ${creatorId}
  `;
  return row ? { ...row } : { ...BADGE_DEFAULTS };
}

/** What a streamer can change about their badge, one thing or several. */
export type BadgeChange = { [K in keyof BadgeSettings]?: BadgeSettings[K] | undefined };

/** Changes what a streamer names and leaves the rest. Their games have it when they next ask. */
export async function saveBadgeSettings(
  sql: Sql,
  creatorId: string,
  change: BadgeChange,
  now: Date,
): Promise<void> {
  const { enabled, corner, size, opacity, saleFlash } = change;
  const row = {
    ...(enabled === undefined ? {} : { enabled }),
    ...(corner === undefined ? {} : { corner }),
    ...(size === undefined ? {} : { size }),
    ...(opacity === undefined ? {} : { opacity }),
    ...(saleFlash === undefined ? {} : { sale_flash: saleFlash }),
    updated_at: now,
  };
  await sql`
    INSERT INTO badge_settings ${sql({ ...row, creator_id: creatorId })}
    ON CONFLICT (creator_id) DO UPDATE SET ${sql(row)}
  `;
}

export interface CreatorBadge extends BadgeSettings {
  /** The code that works in the store now, or null while the streamer has none. */
  code: string | null;
}

/**
 * The badge for a creator copy, as its streamer set it. It never shows a code that the store does
 * not take (plan 6.2): not while the streamer is suspended, and not one that was given to somebody
 * else. That they agreed to the terms need not be asked: before that there is no creator copy.
 */
export async function creatorBadge(
  sql: postgres.Sql,
  entitlementId: string,
): Promise<CreatorBadge> {
  const [row] = await sql<(CreatorBadge & { isSet: boolean })[]>`
    SELECT k.code, b.creator_id IS NOT NULL AS "isSet",
           b.enabled, b.corner, b.size, b.opacity, b.sale_flash AS "saleFlash"
    FROM entitlements e
    LEFT JOIN creators c ON c.user_id = e.user_id
    LEFT JOIN creator_codes k ON k.creator_id = c.id AND k.is_primary
      AND c.status IN ('active', 'paused')
    LEFT JOIN badge_settings b ON b.creator_id = c.id
    WHERE e.id = ${entitlementId}
  `;
  const { isSet, code, ...settings } = row ?? { isSet: false, code: null };
  return { ...(isSet ? (settings as BadgeSettings) : BADGE_DEFAULTS), code: code ?? null };
}

/** Somebody bought a game with the streamer's code. */
export interface BadgeEvent {
  /** 1 for the streamer's first, and so on. */
  number: number;
  /** The game's permanent ID, its slug. */
  game: string;
  occurredAt: Date;
  /** The streamer sent it, to see what it looks like. */
  isTest: boolean;
}

export interface BadgeEvents {
  /** How far this goes: what to pass as `after` the next time. */
  last: number;
  events: BadgeEvent[];
}

/**
 * The sales of a creator copy's streamer that came after number `after`, the oldest first. Null
 * asks only where they are now. So does a number that has not come yet, which is not one of
 * theirs: another streamer was signed in on that computer before.
 */
export async function badgeEvents(
  sql: postgres.Sql,
  entitlementId: string,
  after: number | null,
): Promise<BadgeEvents> {
  const [streamer] = await sql<{ id: string; last: number }[]>`
    SELECT c.id,
           coalesce((SELECT max(number) FROM sale_events WHERE creator_id = c.id), 0)::int AS last
    FROM entitlements e JOIN creators c ON c.user_id = e.user_id
    WHERE e.id = ${entitlementId}
  `;
  if (!streamer) return { last: 0, events: [] };
  if (after === null || after >= streamer.last) return { last: streamer.last, events: [] };
  const events = await sql<BadgeEvent[]>`
    SELECT e.number, g.slug AS game, e.created_at AS "occurredAt", e.is_test AS "isTest"
    FROM sale_events e JOIN games g ON g.id = e.game_id
    WHERE e.creator_id = ${streamer.id} AND e.number > ${after} AND e.kind = 'sale'
      AND NOT e.silent
    ORDER BY e.number
    LIMIT ${BADGE_EVENTS_AT_ONCE}
  `;
  const reached = events.length < BADGE_EVENTS_AT_ONCE ? streamer.last : 0;
  return { last: Math.max(reached, events.at(-1)?.number ?? after), events: [...events] };
}
