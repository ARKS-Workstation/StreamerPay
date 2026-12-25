import {
  DEVICE_CODE_PICKUP_SECONDS,
  DEVICE_CODE_POLL_LEEWAY_SECONDS,
  DEVICE_CODE_POLL_SECONDS,
  DEVICE_CODE_RETENTION_HOURS,
  DEVICE_CODE_SECONDS,
  MAX_ACTIVE_DEVICES,
} from '@sp/config';
import {
  cleanDeviceName,
  isUuid,
  newOpaqueToken,
  newUserCode,
  readOpaqueToken,
  readUserCode,
  sameHash,
} from '@sp/domain';
import type postgres from 'postgres';

import type { LicenceKind } from './licences';
import type { RateLimiter } from './rate-limit';
import type { GAME_PLATFORMS } from './schema/game';

/**
 * Activating a game on a device (RFC 8628, plan 8.2). The game asks for two codes. It polls with
 * the device code, which only it knows; the player types the user code on `/activate`, sees what is
 * asking, and approves. The approval picks the licence and takes one of its device places, and the
 * game's next poll exchanges the code, once, for its tokens.
 *
 * Locks are always taken in the same order, so requests wait for each other and never deadlock: the
 * code, then the licence, then the device.
 */
export type GamePlatform = (typeof GAME_PLATFORMS)[number];

export interface ActivationRequest {
  /** The game's permanent ID, its slug. */
  game: string;
  installId: string;
  platform: GamePlatform;
  /** As the device gives it. It is stored cleaned: the person approving reads it. */
  deviceName: string;
}

export interface StartedActivation {
  /** The game's secret. Only its hash is stored. */
  deviceCode: string;
  userCode: string;
}

/**
 * Starts an activation, or gives null for a game that does not exist. The two codes work for
 * DEVICE_CODE_SECONDS. A user code that another activation is waiting on is drawn again.
 */
export async function startActivation(
  tx: postgres.TransactionSql,
  { game, installId, platform, deviceName }: ActivationRequest,
  now: Date = new Date(),
  drawUserCode: () => string = newUserCode,
): Promise<StartedActivation | null> {
  const [found] = await tx<{ id: string }[]>`SELECT id FROM games WHERE slug = ${game}`;
  if (!found) return null;
  const { id, token, hash } = newOpaqueToken('device_code');
  // Out of 25.6 billion codes, meeting one that waits is rare, and meeting five is a fault.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const userCode = drawUserCode();
    const inserted = await tx`
      INSERT INTO device_codes (id, user_code, device_code_hash, game_id, install_id, platform,
                                device_name, expires_at, created_at)
      VALUES (${id}, ${userCode}, ${hash}, ${found.id}, ${installId}, ${platform},
              ${cleanDeviceName(deviceName, platform)}, ${after(now, DEVICE_CODE_SECONDS)}, ${now})
      ON CONFLICT (user_code) WHERE status = 'pending' DO NOTHING
      RETURNING id
    `;
    if (inserted.length === 1) return { deviceCode: token, userCode };
  }
  throw new Error('no free user code in five tries');
}

/** An approved activation, as the poll that exchanges it sees it. */
export interface ApprovedActivation {
  id: string;
  gameId: string;
  installId: string;
  /** The licence it was approved under. */
  entitlementId: string;
}

export type PollResult =
  /** No such code, already exchanged, or another install's: the game cannot tell which. */
  | { status: 'unknown' }
  | { status: 'pending' }
  | { status: 'slow_down'; retryAfterSeconds: number }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'approved'; activation: ApprovedActivation };

/** What a game adds to its interval on every `slow_down` (RFC 8628 3.5). */
const SLOW_DOWN_SECONDS = 5;

/**
 * One poll. The code's row stays locked until the caller's transaction ends: two polls at once are
 * two polls, one after the other, on whichever api process they arrive, and only one of them can
 * exchange the code. Only a code that still waits can be polled too fast; one that is decided is
 * answered at once.
 */
export async function pollActivation(
  tx: postgres.TransactionSql,
  { deviceCode, installId }: { deviceCode: string; installId: string },
  now: Date = new Date(),
): Promise<PollResult> {
  const presented = readOpaqueToken('device_code', deviceCode);
  if (!presented) return { status: 'unknown' };
  const [code] = await tx<
    {
      device_code_hash: string;
      status: 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';
      game_id: string;
      install_id: string;
      entitlement_id: string | null;
      approved_at: Date | null;
      expires_at: Date;
      last_polled_at: Date | null;
    }[]
  >`
    SELECT device_code_hash, status, game_id, install_id, entitlement_id, approved_at, expires_at,
           last_polled_at
    FROM device_codes WHERE id = ${presented.id}
    FOR UPDATE
  `;
  if (
    !code ||
    !sameHash(code.device_code_hash, presented.hash) ||
    code.install_id !== installId.toLowerCase()
  ) {
    return { status: 'unknown' };
  }

  if (code.status === 'consumed') return { status: 'unknown' };
  if (code.status === 'denied') return { status: 'denied' };
  if (code.status === 'approved' && code.entitlement_id && code.approved_at) {
    const until = later(code.expires_at, after(code.approved_at, DEVICE_CODE_PICKUP_SECONDS));
    if (now >= until) return { status: 'expired' };
    return {
      status: 'approved',
      activation: {
        id: presented.id,
        gameId: code.game_id,
        installId: code.install_id,
        entitlementId: code.entitlement_id,
      },
    };
  }
  if (code.status === 'expired' || now >= code.expires_at) return { status: 'expired' };

  await tx`
    UPDATE device_codes SET last_polled_at = GREATEST(last_polled_at, ${now})
    WHERE id = ${presented.id}
  `;
  const wait = DEVICE_CODE_POLL_SECONDS - DEVICE_CODE_POLL_LEEWAY_SECONDS;
  if (code.last_polled_at && now < after(code.last_polled_at, wait)) {
    return {
      status: 'slow_down',
      retryAfterSeconds: DEVICE_CODE_POLL_SECONDS + SLOW_DOWN_SECONDS,
    };
  }
  return { status: 'pending' };
}

/** Uses an approved code up, in the transaction that polled it: it gives tokens once. */
export async function consumeActivation(
  tx: postgres.TransactionSql,
  activationId: string,
): Promise<void> {
  const consumed = await tx`
    UPDATE device_codes SET status = 'consumed' WHERE id = ${activationId} AND status = 'approved'
  `;
  if (consumed.count !== 1) throw new Error('only an approved activation is exchanged');
}

/** What the person on `/activate` sees before deciding (plan 8.2). */
export interface WaitingActivation {
  /** Names this activation when approving or denying it: what was seen is what is decided. */
  id: string;
  game: { slug: string; title: string };
  platform: GamePlatform;
  deviceName: string;
  expiresAt: Date;
}

export type UserCodeResult =
  | { status: 'found'; activation: WaitingActivation }
  /** This person has approved it already: a second click, or a page loaded again. */
  | { status: 'approved' }
  /** Too late, turned down, or used by someone else. The game shows a new code. */
  | { status: 'expired' }
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/**
 * Finds the activation a signed-in person typed the user code of. Every try counts against the
 * `activate.user_code` limit of the account and the address (plan 3.10), the right ones too, so
 * codes cannot be guessed. The ID it gives is the only way to `approveActivation`.
 */
export async function findActivation(
  sql: postgres.Sql,
  limiter: RateLimiter,
  { typed, userId, ip }: { typed: string; userId: string; ip: string | null },
  now: Date = new Date(),
): Promise<UserCodeResult> {
  const limit = await limiter.check('activate.user_code', { ip, account: userId }, now);
  if (!limit.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: limit.retryAfterSeconds };
  }
  const userCode = readUserCode(typed);
  if (!userCode) return { status: 'not_found' };
  // Once decided or gone, a code may be drawn again: the one that waits comes first.
  const [code] = await sql<(CodeRow & { slug: string; title: string })[]>`
    SELECT c.id, c.status, c.game_id, c.install_id, c.platform, c.device_name, c.expires_at,
           c.approved_by, g.slug, g.title
    FROM device_codes c JOIN games g ON g.id = c.game_id
    WHERE c.user_code = ${userCode}
    ORDER BY (c.status = 'pending') DESC, c.created_at DESC
    LIMIT 1
  `;
  if (!code) return { status: 'not_found' };
  const decided = notWaiting(code, userId, now);
  if (decided) return decided;
  return {
    status: 'found',
    activation: {
      id: code.id,
      game: { slug: code.slug, title: code.title },
      platform: code.platform,
      deviceName: code.device_name,
      expiresAt: code.expires_at,
    },
  };
}

interface CodeRow {
  id: string;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';
  game_id: string;
  install_id: string;
  platform: GamePlatform;
  device_name: string;
  expires_at: Date;
  approved_by: string | null;
}

/** What to say of a code that no longer waits for a decision; null when it does. */
function notWaiting(
  code: CodeRow,
  userId: string,
  now: Date,
): { status: 'approved' } | { status: 'expired' } | null {
  if (code.status === 'pending' && now < code.expires_at) return null;
  return { status: code.approved_by === userId ? 'approved' : 'expired' };
}

/** A device that holds one of a licence's places. */
export interface ActiveDevice {
  id: string;
  name: string;
  platform: GamePlatform;
  lastSeenAt: Date;
}

export type ApprovalResult =
  | { status: 'approved' }
  | { status: 'expired' }
  | { status: 'not_found' }
  /** This account has no copy of the game. */
  | { status: 'no_licence' }
  /** Its only copy is on hold: its payment is disputed (plan 6.7), or a founder paused it. */
  | { status: 'licence_suspended' }
  /** Every place is taken. Approving again works once one of these is removed. */
  | { status: 'device_limit'; limit: number; devices: ActiveDevice[] };

/**
 * Approves an activation for a signed-in person ("Approve this device"). The licence is locked
 * first, so two approvals at once never both take its last place (P11), and one that is ending is
 * never approved. An install that was active before, under this licence or another, moves here: its
 * row is the same, and it takes one place.
 */
export async function approveActivation(
  sql: postgres.Sql,
  { activationId, userId }: { activationId: string; userId: string },
  now: Date = new Date(),
): Promise<ApprovalResult> {
  return sql.begin(async (tx): Promise<ApprovalResult> => {
    const code = await lockCode(tx, activationId);
    if (!code) return { status: 'not_found' };
    const decided = notWaiting(code, userId, now);
    if (decided) return decided;

    const licences = await tx<{ id: string; kind: LicenceKind; status: string }[]>`
      SELECT id, kind, status FROM entitlements
      WHERE user_id = ${userId} AND game_id = ${code.game_id} AND status <> 'revoked'
      ORDER BY id
      FOR NO KEY UPDATE
    `;
    const [licence] = licences
      .filter(({ status }) => status === 'active')
      .sort((a, b) => LICENCE_ORDER.indexOf(a.kind) - LICENCE_ORDER.indexOf(b.kind));
    if (!licence) {
      return { status: licences.length > 0 ? 'licence_suspended' : 'no_licence' };
    }

    const others = await tx<
      { id: string; device_name: string; platform: GamePlatform; last_seen: Date }[]
    >`
      SELECT id, device_name, platform, last_seen FROM devices
      WHERE entitlement_id = ${licence.id} AND removed_at IS NULL
        AND install_id <> ${code.install_id}
      ORDER BY last_seen DESC, id
    `;
    if (others.length >= MAX_ACTIVE_DEVICES) {
      return {
        status: 'device_limit',
        limit: MAX_ACTIVE_DEVICES,
        devices: others.map((device) => ({
          id: device.id,
          name: device.device_name,
          platform: device.platform,
          lastSeenAt: device.last_seen,
        })),
      };
    }
    // The dates of whoever used this install before are not this person's to see.
    await tx`
      INSERT INTO devices (install_id, user_id, game_id, platform, first_seen, last_seen,
                           entitlement_id, device_name)
      VALUES (${code.install_id}, ${userId}, ${code.game_id}, ${code.platform}, ${now}, ${now},
              ${licence.id}, ${code.device_name})
      ON CONFLICT (install_id, game_id) DO UPDATE SET
        user_id = excluded.user_id,
        platform = excluded.platform,
        first_seen = CASE WHEN devices.user_id = excluded.user_id THEN devices.first_seen
                          ELSE excluded.first_seen END,
        last_seen = GREATEST(devices.last_seen, excluded.last_seen),
        entitlement_id = excluded.entitlement_id,
        device_name = excluded.device_name,
        removed_at = NULL
    `;
    await tx`
      UPDATE device_codes
      SET status = 'approved', approved_by = ${userId}, approved_at = ${now},
          entitlement_id = ${licence.id}
      WHERE id = ${code.id}
    `;
    return { status: 'approved' };
  });
}

/**
 * Which copy a person activates who has more than one. A playtest copy comes first: it is there only
 * while the playtest runs, its builds go to no other copy, and it ends with them. A creator's shows
 * the badge, and a bought one counts playtime for a refund.
 */
export const LICENCE_ORDER: readonly LicenceKind[] = ['playtest', 'creator', 'purchase', 'review'];

/** Turns an activation down ("That's not me"). The game's next poll hears it and stops. */
export async function denyActivation(
  sql: postgres.Sql,
  { activationId, userId }: { activationId: string; userId: string },
  now: Date = new Date(),
): Promise<{ status: 'denied' | 'approved' | 'expired' | 'not_found' }> {
  return sql.begin(async (tx) => {
    const code = await lockCode(tx, activationId);
    if (!code) return { status: 'not_found' as const };
    const decided = notWaiting(code, userId, now);
    if (decided) return decided;
    await tx`UPDATE device_codes SET status = 'denied' WHERE id = ${code.id}`;
    return { status: 'denied' as const };
  });
}

async function lockCode(tx: postgres.TransactionSql, id: string): Promise<CodeRow | undefined> {
  if (!isUuid(id)) return undefined;
  const [code] = await tx<CodeRow[]>`
    SELECT id, status, game_id, install_id, platform, device_name, expires_at, approved_by
    FROM device_codes WHERE id = ${id}
    FOR UPDATE
  `;
  return code;
}

/**
 * Removes one of a person's devices and frees its place. Its tokens end with it, so it has to
 * activate again. Returns false when they have no such device, or it was removed already.
 */
export async function removeDevice(
  sql: postgres.Sql,
  { deviceId, userId }: { deviceId: string; userId: string },
  now: Date = new Date(),
): Promise<boolean> {
  if (!isUuid(deviceId)) return false;
  const removed = await sql`
    UPDATE devices SET removed_at = GREATEST(${now}, first_seen)
    WHERE id = ${deviceId} AND user_id = ${userId} AND removed_at IS NULL
  `;
  return removed.count === 1;
}

/** Deletes device codes a day after they expired. The worker runs it hourly. */
export async function pruneDeviceCodes(sql: postgres.Sql, now: Date = new Date()): Promise<number> {
  const cutoff = after(now, -DEVICE_CODE_RETENTION_HOURS * 3600);
  const deleted = await sql`DELETE FROM device_codes WHERE expires_at < ${cutoff}`;
  return deleted.count;
}

const after = (date: Date, seconds: number): Date => new Date(date.getTime() + seconds * 1000);

const later = (a: Date, b: Date): Date => (a.getTime() >= b.getTime() ? a : b);
