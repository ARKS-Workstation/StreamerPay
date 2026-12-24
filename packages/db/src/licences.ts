import { LICENCE_TOKEN_DAYS, REFRESH_TOKEN_DAYS } from '@sp/config';
import { newOpaqueToken, readOpaqueToken, sameHash, uuidv7 } from '@sp/domain';
import type postgres from 'postgres';

import type { ApprovedActivation } from './activation';
import type { entitlements } from './schema/commerce';

/**
 * Licence and refresh tokens (plan 8.3, P11). A licence token lets one install of a game play
 * offline for LICENCE_TOKEN_DAYS. The game gets the next one with its refresh token, which is
 * replaced each time.
 *
 * A refresh token goes on working until one that came after it is used. So a game that never got
 * its answer asks again, and two refreshes at once both succeed. Using a token after that means
 * there are two copies of it, one of them stolen, and nobody can tell which: every token of the
 * device ends, and the game has to be activated again.
 *
 * Locks are taken in the order of `activation.ts`: the code, the licence, the device. Everything
 * here that writes a device's tokens holds the device.
 */
export type LicenceKind = typeof entitlements.$inferSelect.kind;

/** What the api signs into a licence token, and the refresh token that goes with it. */
export interface GivenLicence {
  tokenId: string;
  /** In whole seconds, as a JWT writes them. */
  issuedAt: Date;
  expiresAt: Date;
  entitlementId: string;
  /** The game's permanent ID, its slug. */
  game: string;
  kind: LicenceKind;
  installId: string;
  /** Goes to the game and nowhere else: only its hash is stored. */
  refreshToken: string;
}

export type LicenceResult =
  | { status: 'given'; licence: GivenLicence }
  /** Refunded, lost to a dispute, or withdrawn. */
  | { status: 'ended' }
  /** On hold while its payment is disputed. What the game sent still works later. */
  | { status: 'suspended' }
  /** Not a token of this install, or one that has ended: the game has to be activated again. */
  | { status: 'refused' }
  /** A replaced refresh token was used, so every token of the device has ended. */
  | { status: 'stolen'; deviceId: string };

/**
 * The first tokens after an approval, in the transaction that polled the code. Whatever this device
 * held before ends. `keyId` names the key that is going to sign.
 */
export async function giveFirstLicence(
  tx: postgres.TransactionSql,
  activation: ApprovedActivation,
  keyId: string,
  now: Date = new Date(),
): Promise<LicenceResult> {
  const licence = await lockLicence(tx, activation.entitlementId);
  if (licence.status === 'revoked') return { status: 'ended' };
  if (licence.status === 'suspended') return { status: 'suspended' };
  const [device] = await tx<Device[]>`
    SELECT id, install_id, entitlement_id, removed_at FROM devices
    WHERE install_id = ${activation.installId} AND game_id = ${activation.gameId}
    FOR NO KEY UPDATE
  `;
  // Removed again, or activated for someone else, between the approval and this poll.
  if (!device || !holdsPlace(device, licence)) return { status: 'refused' };
  await endTokens(tx, device, now);
  return { status: 'given', licence: await give(tx, licence, device, keyId, now) };
}

/** Exchanges a refresh token for the next licence and refresh token. */
export async function refreshLicence(
  tx: postgres.TransactionSql,
  { refreshToken, installId }: { refreshToken: string; installId: string },
  keyId: string,
  now: Date = new Date(),
): Promise<LicenceResult> {
  const presented = readOpaqueToken('refresh_token', refreshToken);
  if (!presented) return { status: 'refused' };
  // Read without a lock, to learn whose licence and device to lock.
  const [found] = await tx<
    { token_hash: string; device_id: string; install_id: string; entitlement_id: string }[]
  >`
    SELECT t.token_hash, t.device_id, d.install_id, d.entitlement_id
    FROM refresh_tokens t JOIN devices d ON d.id = t.device_id
    WHERE t.id = ${presented.id}
  `;
  if (
    !found ||
    !sameHash(found.token_hash, presented.hash) ||
    found.install_id !== installId.toLowerCase()
  ) {
    return { status: 'refused' };
  }

  const licence = await lockLicence(tx, found.entitlement_id);
  if (licence.status === 'revoked') return { status: 'ended' };
  const [device] = await tx<Device[]>`
    SELECT id, install_id, entitlement_id, removed_at FROM devices
    WHERE id = ${found.device_id}
    FOR NO KEY UPDATE
  `;
  // Now that nobody else can change it: another refresh may have, while this one waited.
  const [token] = await tx<
    {
      expires_at: Date;
      used_at: Date | null;
      superseded_at: Date | null;
      revoked_at: Date | null;
    }[]
  >`
    SELECT expires_at, used_at, superseded_at, revoked_at
    FROM refresh_tokens WHERE id = ${presented.id}
  `;
  if (!device || !token || !holdsPlace(device, licence)) return { status: 'refused' };
  if (token.revoked_at || now >= token.expires_at) return { status: 'refused' };
  if (token.superseded_at) {
    await endTokens(tx, device, now);
    return { status: 'stolen', deviceId: device.id };
  }
  if (licence.status === 'suspended') return { status: 'suspended' };

  if (!token.used_at) {
    await tx`UPDATE refresh_tokens SET used_at = ${now} WHERE id = ${presented.id}`;
    // The game has it, so it needs none of the others: the one before, or a twin of this one.
    await tx`
      UPDATE refresh_tokens SET superseded_at = ${now}
      WHERE device_id = ${device.id} AND id <> ${presented.id}
        AND superseded_at IS NULL AND revoked_at IS NULL
    `;
  }
  return { status: 'given', licence: await give(tx, licence, device, keyId, now) };
}

interface Licence {
  id: string;
  status: 'active' | 'suspended' | 'revoked';
  kind: LicenceKind;
  game: string;
}

interface Device {
  id: string;
  install_id: string;
  entitlement_id: string;
  removed_at: Date | null;
}

/**
 * Holds a licence as it is: a refund at the same moment either came first and is seen here, or
 * waits until the tokens are there. Refreshes of one licence do not wait for each other.
 */
async function lockLicence(tx: postgres.TransactionSql, id: string): Promise<Licence> {
  const [licence] = await tx<Licence[]>`
    SELECT e.id, e.status, e.kind, g.slug AS game
    FROM entitlements e JOIN games g ON g.id = e.game_id
    WHERE e.id = ${id}
    FOR SHARE OF e
  `;
  if (!licence) throw new Error('a device without its licence');
  return licence;
}

const holdsPlace = (device: Device, licence: Licence): boolean =>
  device.removed_at === null && device.entitlement_id === licence.id;

async function give(
  tx: postgres.TransactionSql,
  licence: Licence,
  device: Device,
  keyId: string,
  now: Date,
): Promise<GivenLicence> {
  const tokenId = uuidv7();
  const refresh = newOpaqueToken('refresh_token');
  const issuedAt = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const expiresAt = days(issuedAt, LICENCE_TOKEN_DAYS);
  await tx`
    INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
    VALUES (${tokenId}, ${keyId}, ${licence.id}, ${device.install_id}, ${issuedAt}, ${expiresAt})
  `;
  await tx`
    INSERT INTO refresh_tokens (id, token_hash, device_id, issued_at, expires_at)
    VALUES (${refresh.id}, ${refresh.hash}, ${device.id}, ${now}, ${days(now, REFRESH_TOKEN_DAYS)})
  `;
  await tx`UPDATE devices SET last_seen = GREATEST(last_seen, ${now}) WHERE id = ${device.id}`;
  return {
    tokenId,
    issuedAt,
    expiresAt,
    entitlementId: licence.id,
    game: licence.game,
    kind: licence.kind,
    installId: device.install_id,
    refreshToken: refresh.token,
  };
}

/** Ends every token of a device; the caller holds it. The database does it when one is removed. */
async function endTokens(tx: postgres.TransactionSql, device: Device, now: Date): Promise<void> {
  await tx`
    UPDATE refresh_tokens SET revoked_at = ${now} WHERE device_id = ${device.id} AND revoked_at IS NULL
  `;
  await tx`
    UPDATE licence_tokens SET revoked_at = GREATEST(${now}, issued_at)
    WHERE entitlement_id = ${device.entitlement_id} AND install_id = ${device.install_id}
      AND revoked_at IS NULL
  `;
}

/** The licence behind a licence token, as the database has it now. */
export interface TokenLicence {
  /** `ended` and `suspended` are the licence's, `revoked` only this token's. */
  status: 'active' | 'suspended' | 'ended' | 'revoked';
  entitlementId: string;
  game: string;
  kind: LicenceKind;
  installId: string;
}

/** `devices.last_seen` is kept to the minute, so a running game does not write at every request. */
const SEEN_EVERY_MS = 60_000;

/**
 * Looks up a licence token by its ID, or gives null for one that was never issued. The caller has
 * checked its signature and expiry. A device whose token is good was seen just now, which is what
 * the player's device list and the refund rules go by (plan 6.6).
 */
export async function readTokenLicence(
  sql: postgres.Sql,
  tokenId: string,
  now: Date = new Date(),
): Promise<TokenLicence | null> {
  const [token] = await sql<
    {
      revoked_at: Date | null;
      entitlement_id: string;
      install_id: string;
      status: Licence['status'];
      kind: LicenceKind;
      game: string;
      device_id: string | null;
      last_seen: Date | null;
    }[]
  >`
    SELECT t.revoked_at, t.entitlement_id, t.install_id, e.status, e.kind, g.slug AS game,
           d.id AS device_id, d.last_seen
    FROM licence_tokens t
    JOIN entitlements e ON e.id = t.entitlement_id
    JOIN games g ON g.id = e.game_id
    LEFT JOIN devices d ON d.install_id = t.install_id AND d.game_id = e.game_id
    WHERE t.jti = ${tokenId}
  `;
  if (!token) return null;
  const licence = {
    entitlementId: token.entitlement_id,
    game: token.game,
    kind: token.kind,
    installId: token.install_id,
  };
  // The licence's end first: a game told only that its token ended would ask for another.
  if (token.status === 'revoked') return { status: 'ended', ...licence };
  if (token.revoked_at) return { status: 'revoked', ...licence };
  if (token.status === 'suspended') return { status: 'suspended', ...licence };
  if (token.device_id && Number(token.last_seen) < now.getTime() - SEEN_EVERY_MS) {
    await sql`
      UPDATE devices SET last_seen = GREATEST(last_seen, ${now}) WHERE id = ${token.device_id}
    `;
  }
  return { status: 'active', ...licence };
}

/** Deletes refresh tokens that have expired. The worker runs it daily. */
export async function pruneRefreshTokens(
  sql: postgres.Sql,
  now: Date = new Date(),
): Promise<number> {
  const deleted = await sql`DELETE FROM refresh_tokens WHERE expires_at < ${now}`;
  return deleted.count;
}

const days = (date: Date, count: number): Date => new Date(date.getTime() + count * 86_400_000);
