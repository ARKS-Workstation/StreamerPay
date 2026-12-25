import {
  overlayToken,
  readOverlayToken,
  sameHash,
  uuidv7,
  type Keyring,
  type OverlayTicket,
} from '@sp/domain';
import type postgres from 'postgres';

import type { overlaySettings as settingsTable } from './schema/monitoring';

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
