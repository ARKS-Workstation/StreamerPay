import { CONSOLE_LINK_SECONDS, WEBAUTHN_CHALLENGE_SECONDS } from '@sp/config';
import {
  canonicalEmail,
  hashSessionToken,
  isSessionToken,
  newSessionToken,
  normalizeEmail,
} from '@sp/domain';
import type postgres from 'postgres';

import { withAudit, writeAudit } from './audit';
import { revokeUserSessions } from './sessions';

/**
 * The ops console's sign-in records (plan 3.4 Auth, 3.9): founders, their passkeys, one-time
 * registration links and WebAuthn challenges. The WebAuthn checks themselves run in the web app;
 * this module only reads and writes what they need, under the rules migration 0017 enforces.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

export type RegistrationLinkKind = 'invite' | 'recovery';

export interface Founder {
  userId: string;
  email: string;
}

export interface UsableLink {
  tokenHash: string;
  userId: string;
  kind: RegistrationLinkKind;
  expiresAt: Date;
}

export interface IssuedLink {
  /** Goes in the link's URL once; only its hash is stored. */
  token: string;
  expiresAt: Date;
}

export interface StoredPasskey {
  id: string;
  userId: string;
  publicKey: Uint8Array;
  signCount: number;
  transports: string[];
  name: string;
}

export interface NewPasskey {
  id: string;
  userId: string;
  publicKey: Uint8Array;
  signCount: number;
  transports: readonly string[];
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  name: string;
}

/** What a challenge is answered for: a new passkey, a sign-in, or one change that needs a passkey. */
export type ChallengePurpose = 'registration' | 'authentication' | 'confirmation';

export interface ConsumedChallenge {
  purpose: ChallengePurpose;
  userId: string | null;
  linkTokenHash: string | null;
  /** The change that a `confirmation` is for, and no other. */
  action: string | null;
}

/** Where a registration link sends a founder; the token stays in the fragment, out of logs. */
export function consoleRegistrationUrl(origin: string, token: string): string {
  return `${origin}/console/register#${token}`;
}

/** The actor an invite from the `console:invite` script is recorded under. */
export const CONSOLE_INVITE_ACTOR = 'system:console-invite';

/** The transports WebAuthn defines; anything else an authenticator reports is dropped. */
export const PASSKEY_TRANSPORTS: ReadonlySet<string> = new Set([
  'ble',
  'cable',
  'hybrid',
  'internal',
  'nfc',
  'smart-card',
  'usb',
]);

const addSeconds = (date: Date, seconds: number): Date => new Date(date.getTime() + seconds * 1000);

/** The founder with this account, if the account is live and on the founders list. */
export async function liveFounder(sql: Sql, userId: string): Promise<Founder | null> {
  const [row] = await sql<{ user_id: string; email: string }[]>`
    SELECT f.user_id, u.email FROM founders f JOIN users u ON u.id = f.user_id
    WHERE f.user_id = ${userId} AND u.deleted_at IS NULL
  `;
  return row ? { userId: row.user_id, email: row.email } : null;
}

async function insertLink(
  sql: Sql,
  input: { userId: string; kind: RegistrationLinkKind; createdBy: string; now: Date },
): Promise<IssuedLink> {
  const token = newSessionToken();
  const expiresAt = addSeconds(input.now, CONSOLE_LINK_SECONDS);
  await sql`
    INSERT INTO console_registration_links (token_hash, user_id, kind, created_by, created_at, expires_at)
    VALUES (${hashSessionToken(token)}, ${input.userId}, ${input.kind}, ${input.createdBy},
            ${input.now}, ${expiresAt})
  `;
  return { token, expiresAt };
}

/**
 * A recovery link works only while the owner who issued it is still a live founder: removing an
 * owner (deleting the account) cancels the links they issued. For a query that names the link `l`.
 */
const issuerStillOwner = (sql: Sql) => sql`
  (l.kind = 'invite' OR EXISTS (
    SELECT 1 FROM founders f JOIN users issuer ON issuer.id = f.user_id
    WHERE 'founder:' || f.user_id::text = l.created_by AND issuer.deleted_at IS NULL))
`;

/**
 * The link a token names, if it is unused, unexpired, its founder still live and, for a recovery
 * link, its issuer still an owner.
 */
export async function usableLink(
  sql: Sql,
  token: string | null | undefined,
  now: Date,
): Promise<UsableLink | null> {
  if (!isSessionToken(token)) return null;
  const [row] = await sql<
    { token_hash: string; user_id: string; kind: RegistrationLinkKind; expires_at: Date }[]
  >`
    SELECT l.token_hash, l.user_id, l.kind, l.expires_at
    FROM console_registration_links l JOIN users u ON u.id = l.user_id
    WHERE l.token_hash = ${hashSessionToken(token)} AND l.used_at IS NULL
      AND l.expires_at > ${now} AND u.deleted_at IS NULL AND ${issuerStillOwner(sql)}
  `;
  return row
    ? { tokenHash: row.token_hash, userId: row.user_id, kind: row.kind, expiresAt: row.expires_at }
    : null;
}

/**
 * Marks a link used, if it still is usable (unused, unexpired, and for a recovery link its issuer
 * still an owner). Exactly one of two racing registrations through the same link gets true.
 */
export async function useLink(sql: Sql, tokenHash: string, now: Date): Promise<boolean> {
  const used = await sql`
    UPDATE console_registration_links l SET used_at = ${now}
    WHERE l.token_hash = ${tokenHash} AND l.used_at IS NULL AND l.expires_at > ${now}
      AND ${issuerStillOwner(sql)}
  `;
  return used.count === 1;
}

/** Stores a fresh WebAuthn challenge (32 random bytes, base64url) for one ceremony. */
export async function storeChallenge(
  sql: Sql,
  input: {
    challenge: string;
    purpose: ChallengePurpose;
    userId?: string | null;
    linkTokenHash?: string | null;
    action?: string | null;
    now: Date;
  },
): Promise<void> {
  await sql`
    INSERT INTO webauthn_challenges
      (challenge, purpose, user_id, link_token_hash, action, created_at, expires_at)
    VALUES (${input.challenge}, ${input.purpose}, ${input.userId ?? null},
            ${input.linkTokenHash ?? null}, ${input.action ?? null}, ${input.now},
            ${addSeconds(input.now, WEBAUTHN_CHALLENGE_SECONDS)})
  `;
}

/**
 * Uses a challenge up, if it was issued for this purpose, is unexpired and unused. Call it before
 * checking the response, so a failed attempt burns the challenge too.
 */
export async function consumeChallenge(
  sql: Sql,
  challenge: string,
  purpose: ChallengePurpose,
  now: Date,
): Promise<ConsumedChallenge | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return null;
  const [row] = await sql<Omit<ConsumedChallenge, 'purpose'>[]>`
    UPDATE webauthn_challenges SET used_at = ${now}
    WHERE challenge = ${challenge} AND purpose = ${purpose} AND used_at IS NULL
      AND expires_at > ${now}
    RETURNING user_id AS "userId", link_token_hash AS "linkTokenHash", action
  `;
  return row ? { purpose, ...row } : null;
}

interface PasskeyRow {
  id: string;
  user_id: string;
  public_key: Uint8Array;
  sign_count: string;
  transports: string[];
  name: string;
}

const toPasskey = (row: PasskeyRow): StoredPasskey => ({
  id: row.id,
  userId: row.user_id,
  publicKey: new Uint8Array(row.public_key),
  signCount: Number(row.sign_count),
  transports: row.transports,
  name: row.name,
});

/** A founder's passkeys that are not revoked, oldest first. */
export async function founderPasskeys(sql: Sql, userId: string): Promise<StoredPasskey[]> {
  const rows = await sql<PasskeyRow[]>`
    SELECT id, user_id, public_key, sign_count::text, transports, name
    FROM passkey_credentials WHERE user_id = ${userId} AND revoked_at IS NULL
    ORDER BY created_at, id
  `;
  return rows.map(toPasskey);
}

/** A passkey that may sign in: not revoked, and its founder's account live. */
export async function signInPasskey(sql: Sql, id: string): Promise<StoredPasskey | null> {
  if (!/^[A-Za-z0-9_-]{22,1364}$/.test(id)) return null;
  const [row] = await sql<PasskeyRow[]>`
    SELECT p.id, p.user_id, p.public_key, p.sign_count::text, p.transports, p.name
    FROM passkey_credentials p JOIN users u ON u.id = p.user_id
    WHERE p.id = ${id} AND p.revoked_at IS NULL AND u.deleted_at IS NULL
  `;
  return row ? toPasskey(row) : null;
}

/** Stores a verified new passkey. Throws on a credential ID that is already registered. */
export async function insertPasskey(sql: Sql, passkey: NewPasskey, now: Date): Promise<void> {
  const transports = passkey.transports.filter((t) => PASSKEY_TRANSPORTS.has(t));
  await sql`
    INSERT INTO passkey_credentials (id, user_id, public_key, sign_count, transports, device_type,
                                     backed_up, name, created_at)
    VALUES (${passkey.id}, ${passkey.userId}, ${Buffer.from(passkey.publicKey)},
            ${passkey.signCount}, ${transports}, ${passkey.deviceType}, ${passkey.backedUp},
            ${passkey.name}, ${now})
  `;
}

/**
 * Records a verified sign-in: the authenticator's new counter (an unsigned 32-bit value, so typed
 * bigint: anything from 2^31 up would overflow an integer parameter) and the time. False when the
 * passkey was revoked meanwhile, or another sign-in already moved the counter to or past this
 * one (a replayed or cloned authenticator); a counter of 0 means the authenticator keeps none.
 */
export async function recordPasskeyUse(
  sql: Sql,
  id: string,
  newCounter: number,
  now: Date,
): Promise<boolean> {
  const updated = await sql`
    UPDATE passkey_credentials SET sign_count = ${newCounter}, last_used_at = ${now}
    WHERE id = ${id} AND revoked_at IS NULL
      AND (sign_count < ${newCounter}::bigint OR (${newCounter}::bigint = 0 AND sign_count = 0))
  `;
  return updated.count === 1;
}

/** Thrown when a recovery link is asked for someone who is not another live founder. */
export class RecoveryTargetError extends Error {
  constructor() {
    super('recovery links are only for another owner');
    this.name = 'RecoveryTargetError';
  }
}

/**
 * Issues a recovery registration link for another owner (3.9) and audits it, in one transaction.
 * The issuer must be a live founder (the database checks this too); the target must be another
 * one. Runs as the application role.
 */
export async function issueRecoveryLink(
  sql: postgres.Sql,
  input: { issuerId: string; targetUserId: string; reason: string; now: Date },
): Promise<IssuedLink> {
  return withAudit(
    sql,
    {
      actor: `founder:${input.issuerId}`,
      action: 'console.recovery_link.issue',
      entity: `founder:${input.targetUserId}`,
      reason: input.reason,
      now: input.now,
    },
    async (tx, now) => {
      const target = await liveFounder(tx, input.targetUserId);
      if (!target || target.userId === input.issuerId) throw new RecoveryTargetError();
      const link = await insertLink(tx, {
        userId: target.userId,
        kind: 'recovery',
        createdBy: `founder:${input.issuerId}`,
        now,
      });
      return {
        before: null,
        after: { kind: 'recovery', expiresAt: link.expiresAt.toISOString() },
        result: link,
      };
    },
  );
}

/** A live founder as the console's owners list shows them. */
export interface FounderSummary {
  userId: string;
  email: string;
  addedAt: Date;
  /** Passkeys that are not revoked. */
  passkeys: number;
}

/** Every live founder, in the order they were added (the console's owners list, plan 3.9). */
export async function listFounders(sql: Sql): Promise<FounderSummary[]> {
  const rows = await sql<{ user_id: string; email: string; added_at: Date; passkeys: string }[]>`
    SELECT f.user_id, u.email, f.added_at,
           (SELECT count(*) FROM passkey_credentials p
            WHERE p.user_id = f.user_id AND p.revoked_at IS NULL)::text AS passkeys
    FROM founders f JOIN users u ON u.id = f.user_id
    WHERE u.deleted_at IS NULL
    ORDER BY f.added_at, f.user_id
  `;
  return rows.map((row) => ({
    userId: row.user_id,
    email: row.email,
    addedAt: row.added_at,
    passkeys: Number(row.passkeys),
  }));
}

/** Whether this founder has the console's single-key shortcuts on (design 8.2). */
export async function founderShortcuts(sql: Sql, userId: string): Promise<boolean> {
  const [row] = await sql<{ shortcuts: boolean }[]>`
    SELECT shortcuts FROM founders WHERE user_id = ${userId}
  `;
  return row?.shortcuts ?? true;
}

/**
 * Switches them on or off for this founder. It is their own keyboard, and nobody else's business,
 * so the audit log says nothing of it.
 */
export async function setFounderShortcuts(sql: Sql, userId: string, on: boolean): Promise<void> {
  await sql`UPDATE founders SET shortcuts = ${on} WHERE user_id = ${userId}`;
}

/** A founder's passkey as the console lists it (never the key itself). */
export interface PasskeySummary {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

/** A live founder's passkeys that are not revoked, oldest first; null if not a live founder. */
export async function listFounderPasskeys(
  sql: Sql,
  userId: string,
): Promise<PasskeySummary[] | null> {
  if (!(await liveFounder(sql, userId))) return null;
  const rows = await sql<
    { id: string; name: string; created_at: Date; last_used_at: Date | null }[]
  >`
    SELECT id, name, created_at, last_used_at
    FROM passkey_credentials WHERE user_id = ${userId} AND revoked_at IS NULL
    ORDER BY created_at, id
  `;
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }));
}

/** Thrown for a passkey that is not a live founder's, or is already revoked. */
export class PasskeyNotFoundError extends Error {
  constructor() {
    super('no such passkey');
    this.name = 'PasskeyNotFoundError';
  }
}

/** Thrown when a founder would revoke their own last passkey and lock themselves out. */
export class LastOwnPasskeyError extends Error {
  constructor() {
    super('this is your last passkey');
    this.name = 'LastOwnPasskeyError';
  }
}

/**
 * Revokes a founder's passkey and ends every session of theirs, audited with the reason, in one
 * transaction (runbook: a lost or leaked passkey). Any owner may revoke any owner's passkey, the
 * last one included (a recovery link then replaces it), but not their own last one.
 */
export async function revokePasskey(
  sql: postgres.Sql,
  input: { actorId: string; userId: string; passkeyId: string; reason: string; now: Date },
): Promise<{ remaining: number; sessionsEnded: number }> {
  return withAudit(
    sql,
    {
      actor: `founder:${input.actorId}`,
      action: 'console.passkey.revoke',
      entity: `founder:${input.userId}`,
      reason: input.reason,
      now: input.now,
    },
    async (tx, now) => {
      if (!(await liveFounder(tx, input.actorId))) throw new PasskeyNotFoundError();
      if (!(await liveFounder(tx, input.userId))) throw new PasskeyNotFoundError();
      const live = await tx<{ id: string; name: string }[]>`
        SELECT id, name FROM passkey_credentials
        WHERE user_id = ${input.userId} AND revoked_at IS NULL
        ORDER BY created_at, id
        FOR UPDATE
      `;
      const passkey = live.find((p) => p.id === input.passkeyId);
      if (!passkey) throw new PasskeyNotFoundError();
      if (input.actorId === input.userId && live.length === 1) throw new LastOwnPasskeyError();
      await tx`UPDATE passkey_credentials SET revoked_at = ${now} WHERE id = ${passkey.id}`;
      const sessionsEnded = await revokeUserSessions(tx, input.userId, now);
      return {
        before: { passkey: passkey.id, name: passkey.name },
        after: { passkey: passkey.id, revoked: true, sessionsEnded },
        result: { remaining: live.length - 1, sessionsEnded },
      };
    },
  );
}

/** Thrown when sign-out-everywhere names someone who is not a live founder. */
export class FounderNotFoundError extends Error {
  constructor() {
    super('no such owner');
    this.name = 'FounderNotFoundError';
  }
}

/** Ends every session of a founder (their own or another owner's), audited with the reason. */
export async function signOutFounderEverywhere(
  sql: postgres.Sql,
  input: { actorId: string; userId: string; reason: string; now: Date },
): Promise<{ sessionsEnded: number }> {
  return withAudit(
    sql,
    {
      actor: `founder:${input.actorId}`,
      action: 'console.sessions.revoke_all',
      entity: `founder:${input.userId}`,
      reason: input.reason,
      now: input.now,
    },
    async (tx, now) => {
      if (!(await liveFounder(tx, input.actorId))) throw new FounderNotFoundError();
      if (!(await liveFounder(tx, input.userId))) throw new FounderNotFoundError();
      const sessionsEnded = await revokeUserSessions(tx, input.userId, now);
      return { before: null, after: { sessionsEnded }, result: { sessionsEnded } };
    },
  );
}

/**
 * Makes an account a founder and issues its invite link: the `console:invite` script. The
 * application role may not add founders, so this runs through the privileged connection (the
 * one migrations use) as sp_migrator, and is audited in the same transaction.
 */
export async function issueConsoleInvite(
  privileged: postgres.Sql,
  input: { email: string; now: Date },
): Promise<
  IssuedLink & {
    userId: string;
    /** The account's own address. */
    email: string;
    /** The address as typed, canonicalized; differs from `email` for an alias match. */
    typedEmail: string;
    newAccount: boolean;
    /** False when the account already was a founder (a fresh link for an existing one). */
    founderAdded: boolean;
  }
> {
  const email = canonicalEmail(input.email);
  const emailNormalized = normalizeEmail(email);
  return privileged.begin(async (tx) => {
    await tx`SET LOCAL ROLE sp_migrator`;
    const [existing] = await tx<{ id: string; email: string }[]>`
      SELECT id, email FROM users WHERE email_normalized = ${emailNormalized} AND deleted_at IS NULL
      FOR UPDATE
    `;
    let userId = existing?.id;
    if (!userId) {
      const [created] = await tx<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${emailNormalized})
        RETURNING id
      `;
      userId = created?.id ?? '';
    }
    // The address of the account that becomes a founder, which may differ from the one typed
    // (a plus-tag, Gmail dots or googlemail.com match the same account).
    const accountEmail = existing?.email ?? email;
    const added = await tx`
      INSERT INTO founders (user_id, added_at) VALUES (${userId}, ${input.now})
      ON CONFLICT (user_id) DO NOTHING
    `;
    const link = await insertLink(tx, {
      userId,
      kind: 'invite',
      createdBy: CONSOLE_INVITE_ACTOR,
      now: input.now,
    });
    await writeAudit(
      tx,
      {
        actor: CONSOLE_INVITE_ACTOR,
        action: 'console.invite',
        entity: `founder:${userId}`,
        after: {
          email: accountEmail,
          founderAdded: added.count === 1,
          expiresAt: link.expiresAt.toISOString(),
        },
      },
      input.now,
    );
    return {
      ...link,
      userId,
      email: accountEmail,
      typedEmail: email,
      newAccount: !existing,
      founderAdded: added.count === 1,
    };
  });
}

/** Deletes challenges that expired more than a day ago; the worker runs it with session pruning. */
export async function pruneWebauthnChallenges(
  sql: postgres.Sql,
  now: Date = new Date(),
): Promise<number> {
  const deleted = await sql`
    DELETE FROM webauthn_challenges WHERE expires_at < ${addSeconds(now, -86_400)}
  `;
  return deleted.count;
}
