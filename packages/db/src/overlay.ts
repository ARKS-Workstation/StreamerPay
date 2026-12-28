import { OVERLAY_FRESH_SECONDS } from '@sp/config';
import {
  overlayToken,
  readOverlayToken,
  sameHash,
  uuidv7,
  type Keyring,
  type OverlayAlertKind,
  type OverlayCounter,
  type OverlayTicket,
} from '@sp/domain';
import type postgres from 'postgres';

import { listStoreGames } from './games';
import { orderIsHeldFor, probablyStolen } from './holds';
import type { overlaySettings as settingsTable } from './schema/monitoring';
import { RISKY } from './settlement';

/**
 * The stream overlay (plan 9.7, T39; design 8.3; docs/db.md "The overlay"). A streamer has one
 * address for it at a time, whose token is kept only as a hash. Whoever has the address can see that
 * somebody bought a game with the streamer's code, and how many did. It says nothing of a price, a
 * country, a buyer or earnings (AT-37), and changes nothing.
 */
type Sql = postgres.Sql | postgres.TransactionSql;
type Row = typeof settingsTable.$inferSelect;

/** Where things stand on the overlay. */
export interface OverlayLayout {
  alertAt: Row['alertAt'];
  counterAt: Row['counterAt'];
  /** Alerts fade in and out, and nothing travels (design 8.3). */
  calm: boolean;
  /** Goes up with every change. */
  version: number;
}

/** What a streamer set about their overlay. */
export interface OverlaySettings extends OverlayLayout {
  /** What the counter counts, or that there is none. Null until they choose. */
  counter: Row['counter'];
}

/** The settings of a streamer who has changed none. */
export const OVERLAY_DEFAULTS: Readonly<OverlaySettings> = {
  alertAt: 'top_center',
  counterAt: 'top_right',
  counter: null,
  calm: false,
  version: 0,
};

interface AddressInput {
  creatorId: string;
  /** The keys that the secret in it comes from. */
  sealing: Keyring;
  now: Date;
}

/** Of two who want something of a streamer's address at once, the second waits for the first. */
const holdAddress = (tx: postgres.TransactionSql, creatorId: string) => tx`
  SELECT pg_advisory_xact_lock(hashtextextended(${`overlay_token:${creatorId}`}, 0))
`;

async function newAddress(
  tx: postgres.TransactionSql,
  { creatorId, sealing, now }: AddressInput,
): Promise<string> {
  const { id, token, hash, keyVersion } = overlayToken(sealing, uuidv7());
  await tx`
    INSERT INTO overlay_tokens (id, creator_id, token_hash, key_version, created_at)
    VALUES (${id}, ${creatorId}, ${hash}, ${keyVersion}, ${now})
  `;
  return token;
}

/**
 * The token in a streamer's address for OBS. Whoever asks for the first time gets their first one.
 * Null when the key that it came from is gone: the overlay works on, but only a new address can be
 * shown.
 */
export async function overlayAddressToken(
  sql: postgres.Sql,
  input: AddressInput,
): Promise<string | null> {
  const { creatorId, sealing } = input;
  return sql.begin(async (tx) => {
    await holdAddress(tx, creatorId);
    const [live] = await tx<{ id: string; hash: string; keyVersion: number }[]>`
      SELECT id, token_hash AS hash, key_version AS "keyVersion" FROM overlay_tokens
      WHERE creator_id = ${creatorId} AND revoked_at IS NULL
    `;
    if (!live) return newAddress(tx, input);
    if (!sealing.versions.includes(live.keyVersion)) return null;
    const made = overlayToken(sealing, live.id, live.keyVersion);
    return sameHash(made.hash, live.hash) ? made.token : null;
  });
}

/**
 * Gives a streamer a new address and ends the one before it, whose overlays go blank within seconds.
 * Returns its token.
 */
export async function renewOverlayAddress(sql: postgres.Sql, input: AddressInput): Promise<string> {
  const { creatorId, now } = input;
  return sql.begin(async (tx) => {
    await holdAddress(tx, creatorId);
    await tx`
      UPDATE overlay_tokens SET revoked_at = ${now}
      WHERE creator_id = ${creatorId} AND revoked_at IS NULL
    `;
    return newAddress(tx, input);
  });
}

/** An overlay that may show itself: for whom, and how. */
export interface OverlayPass extends OverlayTicket {
  layout: OverlayLayout;
}

async function liveOverlay(
  sql: Sql,
  tokenId: string,
): Promise<(OverlayPass & { hash: string }) | null> {
  const [row] = await sql<(OverlayLayout & OverlayTicket & { hash: string })[]>`
    SELECT t.id AS "tokenId", t.creator_id AS "creatorId", t.token_hash AS hash,
           coalesce(s.alert_at, ${OVERLAY_DEFAULTS.alertAt}) AS "alertAt",
           coalesce(s.counter_at, ${OVERLAY_DEFAULTS.counterAt}) AS "counterAt",
           coalesce(s.calm, ${OVERLAY_DEFAULTS.calm}) AS calm,
           coalesce(s.version, ${OVERLAY_DEFAULTS.version}) AS version
    FROM overlay_tokens t
    LEFT JOIN overlay_settings s ON s.creator_id = t.creator_id
    WHERE t.id = ${tokenId} AND t.revoked_at IS NULL
  `;
  if (!row) return null;
  const { creatorId, hash, ...layout } = row;
  const { alertAt, counterAt, calm, version } = layout;
  return { tokenId, creatorId, hash, layout: { alertAt, counterAt, calm, version } };
}

/** The overlay that a token opens, or null for one that was changed or never was. */
export async function overlayOfToken(sql: Sql, token: string): Promise<OverlayPass | null> {
  const read = readOverlayToken(token);
  const found = read && (await liveOverlay(sql, read.id));
  if (!found || !sameHash(found.hash, read.hash)) return null;
  const { hash: _, ...pass } = found;
  return pass;
}

/** The same for a ticket, which stands and falls with the token that it was made from. */
export async function overlayOfTicket(
  sql: Sql,
  { tokenId }: OverlayTicket,
): Promise<OverlayPass | null> {
  const found = await liveOverlay(sql, tokenId);
  if (!found) return null;
  const { hash: _, ...pass } = found;
  return pass;
}

/** Something that an overlay has an alert for. */
export interface OverlayEvent {
  /** 1 for the streamer's first, and so on. */
  number: number;
  kind: OverlayAlertKind;
  /** The game's name. */
  game: string;
  /** The streamer sent it, to see what it looks like. */
  isTest: boolean;
}

/** All that an overlay can learn about its streamer at one moment. */
export interface OverlayState {
  /** The row of the token that is live. A ticket that came from another one is closed. */
  tokenId: string | null;
  /** The code that works in the store. Without one, the overlay shows nothing. */
  code: string | null;
  /** The version of the layout. */
  version: number;
  /** The number of the last event there is. */
  last: number;
  /** The events that are news still, the oldest first. */
  events: OverlayEvent[];
  counter: { kind: OverlayCounter; value: number } | null;
}

/** The most events that count as news at once: more than anybody could tell apart. */
const EVENTS_AT_ONCE = 1000;

const NOBODY: Readonly<OverlayState> = {
  ...{ tokenId: null, code: null, version: 0, last: 0, events: [], counter: null },
};

/** The same for one streamer. */
export async function overlayState(sql: Sql, creatorId: string, now: Date): Promise<OverlayState> {
  return (await overlayStates(sql, [creatorId], now)).get(creatorId) ?? { ...NOBODY };
}

/**
 * What the overlays of these streamers may show now, by the streamer: one look at the database,
 * however many they are and whatever they show. A streamer who is gone has nothing to show.
 *
 * The code is the one that the store takes, as on the badge: none while the streamer is suspended.
 * Test alerts are shown and never counted, and a silent sale is counted and never shown. "This stream"
 * is since we saw them go live, or since they pressed "Reset" if that was later. While we do not see
 * them live, it is since their last stream ended, so that one we know nothing of counts as well.
 *
 * "All time" counts the orders, and not what was announced: every credited sale, refunded or not, until
 * we find that it was their own purchase or fraud, and also one that we credit later (Creator Terms
 * 2.1 (q), 8.4).
 */
export async function overlayStates(
  sql: Sql,
  creatorIds: readonly string[],
  now: Date,
): Promise<Map<string, OverlayState>> {
  const sales = (since: postgres.PendingQuery<postgres.Row[]>) => sql`
    (SELECT count(*) FROM sale_events e
     WHERE e.creator_id = c.id AND e.kind = 'sale' AND NOT e.is_test AND e.created_at >= ${since})
  `;
  const everSold = sql`
    (SELECT count(*) FROM orders o JOIN creator_codes own ON own.id = o.creator_code_id
     WHERE own.creator_id = c.id AND o.attribution = 'credited' AND o.paid_at IS NOT NULL
       AND NOT ${probablyStolen(sql)}
       -- One that looks risky counts from when its alert comes, once we have let it go.
       AND NOT (o.radar_risk_level IN ${sql(RISKY)} AND ${orderIsHeldFor(sql, 'radar_elevated')}))
  `;
  const rows = await sql<
    (Omit<OverlayState, 'counter'> & {
      creatorId: string;
      counting: OverlayCounter | null;
      value: number | null;
    })[]
  >`
    SELECT c.id AS "creatorId", t.id AS "tokenId", k.code, coalesce(s.version, ${OVERLAY_DEFAULTS.version}) AS version,
           coalesce((SELECT max(number) FROM sale_events e WHERE e.creator_id = c.id), 0) AS last,
           coalesce(
             (SELECT json_agg(json_build_object(
                       'number', e.number, 'game', g.title, 'isTest', e.is_test,
                       'kind', CASE e.kind WHEN 'sale' THEN 'sale' ELSE 'signup' END
                     ) ORDER BY e.number)
              FROM (SELECT * FROM sale_events e WHERE e.creator_id = c.id
                    ORDER BY e.number DESC LIMIT ${EVENTS_AT_ONCE}) e
              JOIN games g ON g.id = e.game_id
              WHERE NOT e.silent
                AND e.created_at > ${now}::timestamptz - make_interval(secs => ${OVERLAY_FRESH_SECONDS})),
             '[]'
           ) AS events,
           counts.counting,
           (CASE counts.counting
              WHEN 'stream' THEN ${sales(sql`coalesce(greatest(
                (SELECT CASE WHEN bool_or(l.is_live) THEN min(l.since) FILTER (WHERE l.is_live)
                             ELSE max(l.since) END
                 FROM live_status l WHERE l.creator_id = c.id),
                s.counted_from
              ), '-infinity')`)}
              WHEN 'today' THEN ${sales(
                sql`date_trunc('day', ${now}::timestamptz, coalesce(d.time_zone, 'UTC'))`,
              )}
              WHEN 'all_time' THEN ${everSold}
              WHEN 'signups' THEN (
                SELECT count(*)
                FROM notify_signups n
                JOIN creator_codes o ON o.id = n.creator_code_id AND o.creator_id = c.id
                JOIN games g ON g.id = n.game_id AND g.status IN ('announced', 'playtest')
                WHERE n.confirmed_at IS NOT NULL AND n.uncounted IS NULL
              )
            END)::int AS value
    FROM creators c
    LEFT JOIN overlay_tokens t ON t.creator_id = c.id AND t.revoked_at IS NULL
    LEFT JOIN creator_codes k ON k.creator_id = c.id AND k.is_primary
      AND c.status IN ('active', 'paused')
    LEFT JOIN overlay_settings s ON s.creator_id = c.id
    LEFT JOIN dashboard_settings d ON d.creator_id = c.id
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE status = 'on_sale') AS sold,
             count(*) FILTER (WHERE status IN ('announced', 'playtest')) AS coming
      FROM games
    ) store
    CROSS JOIN LATERAL (
      SELECT CASE
               WHEN s.counter = 'off' THEN NULL
               -- Until they choose, sign-ups for as long as nothing is sold. Without a launch to
               -- come there are none to count, whatever they chose.
               WHEN coalesce(s.counter, CASE WHEN store.sold = 0 THEN 'signups' END) = 'signups'
                 THEN CASE WHEN store.coming > 0 THEN 'signups' ELSE 'stream' END
               ELSE coalesce(s.counter, 'stream')
             END AS counting
    ) counts
    WHERE c.id = ANY(${[...creatorIds]}::uuid[])
  `;
  return new Map(
    rows.map(({ creatorId, counting, value, ...state }) => [
      creatorId,
      { ...state, counter: counting && { kind: counting, value: value ?? 0 } },
    ]),
  );
}

/** What a streamer can change about their overlay, one thing or several. */
export type OverlayChange = {
  [K in Exclude<keyof OverlaySettings, 'version'>]?: OverlaySettings[K] | undefined;
};

/** What a streamer set, or the defaults. */
export async function overlaySettings(sql: Sql, creatorId: string): Promise<OverlaySettings> {
  const [row] = await sql<OverlaySettings[]>`
    SELECT alert_at AS "alertAt", counter_at AS "counterAt", counter, calm, version
    FROM overlay_settings WHERE creator_id = ${creatorId}
  `;
  return row ? { ...row } : { ...OVERLAY_DEFAULTS };
}

/**
 * Changes what a streamer names and leaves the rest. An overlay that is open follows within seconds.
 * False, and nothing is changed, when the alert and the counter would stand in one place: the
 * database holds that, so it is true of two changes at once as well.
 */
export async function saveOverlaySettings(
  sql: postgres.Sql,
  creatorId: string,
  change: OverlayChange,
  now: Date,
): Promise<boolean> {
  const { alertAt, counterAt, counter, calm } = change;
  const row = {
    ...(alertAt === undefined ? {} : { alert_at: alertAt }),
    ...(counterAt === undefined ? {} : { counter_at: counterAt }),
    ...(counter === undefined ? {} : { counter }),
    ...(calm === undefined ? {} : { calm }),
    updated_at: now,
  };
  try {
    await sql`
      INSERT INTO overlay_settings ${sql({ ...row, creator_id: creatorId })}
      ON CONFLICT (creator_id) DO UPDATE
      SET ${sql(row)}, version = overlay_settings.version + 1
    `;
    return true;
  } catch (error) {
    if (isSamePlace(error)) return false;
    throw error;
  }
}

/** The alert and the counter cannot have one place (0130). */
const isSamePlace = (error: unknown): boolean =>
  error instanceof Error &&
  'constraint_name' in error &&
  error.constraint_name === 'overlay_settings_check';

/** "This stream" counts from now on (plan 9.7). */
export async function resetOverlayCount(sql: Sql, creatorId: string, now: Date): Promise<void> {
  await sql`
    INSERT INTO overlay_settings (creator_id, counted_from, updated_at)
    VALUES (${creatorId}, ${now}, ${now})
    ON CONFLICT (creator_id) DO UPDATE
    SET counted_from = excluded.counted_from, updated_at = excluded.updated_at
  `;
}

/**
 * Shows an alert marked TEST on the streamer's overlay, for the first game in the store. It counts
 * nowhere (plan 9.7).
 */
export async function sendTestAlert(sql: Sql, creatorId: string, now: Date): Promise<void> {
  const [game] = await listStoreGames(sql);
  if (!game) throw new Error('there is no game to show an alert for');
  await sql`
    INSERT INTO sale_events (creator_id, game_id, kind, is_test, created_at)
    SELECT ${creatorId}, id, 'sale', true, ${now} FROM games WHERE slug = ${game.slug}
  `;
}
