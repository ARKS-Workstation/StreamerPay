import {
  SESSION_POLICIES,
  SESSION_RETENTION_DAYS,
  SESSION_TOUCH_SECONDS,
  type SessionMethod,
  type SessionPolicy,
} from '@sp/config';
import { hashSessionToken, isSessionToken, newSessionToken } from '@sp/domain';
import type postgres from 'postgres';

import { endReleaseTokens } from './release-tokens';

/** A live session, as a request sees it. The token itself is only ever in the cookie. */
export interface Session {
  /** The SHA-256 of the token: names this session in audit rows and sign-out lists. */
  id: string;
  userId: string;
  method: SessionMethod;
  createdAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

/** A session just signed in: the token for the cookie, and how long the cookie should live. */
export interface IssuedSession {
  token: string;
  session: Session;
  /** Seconds to the absolute limit, the cookie's Max-Age: the browser drops it then too. */
  maxAgeSeconds: number;
}

export interface SignInInput {
  userId: string;
  method: SessionMethod;
  /** The session cookie the browser sent, if any. It is revoked (rotation on sign-in). */
  presentedToken?: string | null;
}

export interface SessionStore {
  /**
   * Starts a session with a fresh token. Any session the browser presented is revoked in the same
   * transaction, so a token planted before sign-in (session fixation) never becomes signed in.
   */
  signIn(input: SignInInput): Promise<IssuedSession>;
  /**
   * The live session for a cookie's token, or null when there is none: unknown, revoked, idle too
   * long, past its absolute limit, or its account deleted. A live session's idle limit moves on,
   * at most once a minute, and never past the absolute limit.
   */
  read(token: string | null | undefined): Promise<Session | null>;
  /** Signs a session out. True if it was live (read() would have accepted it). */
  revoke(token: string | null | undefined): Promise<boolean>;
  /**
   * Signs every session of an account out (account deletion, bank-detail change). Returns how
   * many were live.
   */
  revokeAllForUser(userId: string): Promise<number>;
}

export interface SessionStoreOptions {
  /** The current time; tests move it. */
  clock?: () => Date;
  policies?: Readonly<Record<SessionMethod, SessionPolicy>>;
  touchSeconds?: number;
}

/** Sign-in for an account that does not exist or was deleted. */
export class SessionUserError extends Error {
  constructor() {
    super('no live account to sign in');
    this.name = 'SessionUserError';
  }
}

interface SessionRow {
  token_hash: string;
  user_id: string;
  method: SessionMethod;
  created_at: Date;
  last_seen_at: Date;
  idle_expires_at: Date;
  absolute_expires_at: Date;
}

const toSession = (row: SessionRow): Session => ({
  id: row.token_hash,
  userId: row.user_id,
  method: row.method,
  createdAt: row.created_at,
  lastSeenAt: row.last_seen_at,
  idleExpiresAt: row.idle_expires_at,
  absoluteExpiresAt: row.absolute_expires_at,
});

const addSeconds = (date: Date, seconds: number): Date => new Date(date.getTime() + seconds * 1000);

const earlier = (a: Date, b: Date): Date => (a.getTime() <= b.getTime() ? a : b);

/** Cookie sessions on the `sessions` table (plan 3.4 Auth), shared by `web` and `api`. */
export function createSessionStore(
  sql: postgres.Sql,
  options: SessionStoreOptions = {},
): SessionStore {
  const clock = options.clock ?? (() => new Date());
  const policies = options.policies ?? SESSION_POLICIES;
  const touchMs = (options.touchSeconds ?? SESSION_TOUCH_SECONDS) * 1000;

  return {
    async signIn({ userId, method, presentedToken }) {
      const policy = policies[method];
      const now = clock();
      const absolute = addSeconds(now, policy.absoluteSeconds);
      const idle = earlier(addSeconds(now, policy.idleSeconds), absolute);
      const token = newSessionToken();
      const tokenHash = hashSessionToken(token);

      const row = await sql.begin(async (tx) => {
        let rotatedFrom: string | null = null;
        if (isSessionToken(presentedToken)) {
          const previousHash = hashSessionToken(presentedToken);
          const [previous] = await tx<{ user_id: string }[]>`
            UPDATE sessions SET revoked_at = ${now}
            WHERE token_hash = ${previousHash} AND revoked_at IS NULL
            RETURNING user_id
          `;
          // The chain links one person's sessions only; another account's cookie is just revoked.
          if (previous?.user_id === userId) rotatedFrom = previousHash;
        }
        const [created] = await tx<SessionRow[]>`
          INSERT INTO sessions (token_hash, user_id, method, created_at, last_seen_at,
                                idle_expires_at, absolute_expires_at, rotated_from)
          SELECT ${tokenHash}, id, ${method}, ${now}, ${now}, ${idle}, ${absolute}, ${rotatedFrom}
          FROM users WHERE id = ${userId} AND deleted_at IS NULL
          RETURNING token_hash, user_id, method, created_at, last_seen_at, idle_expires_at,
                    absolute_expires_at
        `;
        if (!created) throw new SessionUserError();
        return created;
      });
      return {
        token,
        session: toSession(row),
        maxAgeSeconds: Math.floor((absolute.getTime() - now.getTime()) / 1000),
      };
    },

    async read(token) {
      if (!isSessionToken(token)) return null;
      const now = clock();
      const tokenHash = hashSessionToken(token);
      const [row] = await sql<SessionRow[]>`
        SELECT s.token_hash, s.user_id, s.method, s.created_at, s.last_seen_at, s.idle_expires_at,
               s.absolute_expires_at
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ${tokenHash} AND s.revoked_at IS NULL AND u.deleted_at IS NULL
          AND s.idle_expires_at > ${now} AND s.absolute_expires_at > ${now}
      `;
      if (!row) return null;
      if (now.getTime() - row.last_seen_at.getTime() < touchMs) return toSession(row);

      const idle = earlier(
        addSeconds(now, policies[row.method].idleSeconds),
        row.absolute_expires_at,
      );
      // Revoked or expired since the read: no session. Two requests touching at once both win.
      const [touched] = await sql<SessionRow[]>`
        UPDATE sessions
        SET last_seen_at = GREATEST(last_seen_at, ${now}),
            idle_expires_at = GREATEST(idle_expires_at, ${idle})
        WHERE token_hash = ${tokenHash} AND revoked_at IS NULL AND idle_expires_at > ${now}
        RETURNING token_hash, user_id, method, created_at, last_seen_at, idle_expires_at,
                  absolute_expires_at
      `;
      return touched ? toSession(touched) : null;
    },

    async revoke(token) {
      if (!isSessionToken(token)) return false;
      const now = clock();
      // Expired rows are revoked too (harmless), but only a session read() would accept counts.
      const revoked = await sql<{ live: boolean }[]>`
        UPDATE sessions s SET revoked_at = ${now}
        FROM users u
        WHERE s.token_hash = ${hashSessionToken(token)} AND s.revoked_at IS NULL AND u.id = s.user_id
        RETURNING (s.idle_expires_at > ${now} AND s.absolute_expires_at > ${now}
                   AND u.deleted_at IS NULL) AS live
      `;
      return revoked.some((row) => row.live);
    },

    revokeAllForUser: (userId) => revokeUserSessions(sql, userId, clock()),
  };
}

/**
 * Ends every session of an account ("sign out everywhere"), in the caller's transaction if it is
 * one, and a founder's release token with them: it was made from one of those sessions. Returns how
 * many sessions were live.
 */
export async function revokeUserSessions(
  sql: postgres.Sql | postgres.TransactionSql,
  userId: string,
  now: Date,
): Promise<number> {
  const revoked = await sql<{ live: boolean }[]>`
    UPDATE sessions s SET revoked_at = ${now}
    FROM users u
    WHERE s.user_id = ${userId} AND s.revoked_at IS NULL AND u.id = s.user_id
    RETURNING (s.idle_expires_at > ${now} AND s.absolute_expires_at > ${now}
               AND u.deleted_at IS NULL) AS live
  `;
  await endReleaseTokens(sql, userId, now);
  return revoked.filter((row) => row.live).length;
}

/**
 * Deletes sessions that ended (idle, past the absolute limit, or revoked) more than
 * SESSION_RETENTION_DAYS ago. The worker runs it daily.
 */
export async function pruneSessions(sql: postgres.Sql, now: Date = new Date()): Promise<number> {
  const cutoff = addSeconds(now, -SESSION_RETENTION_DAYS * 86_400);
  const deleted = await sql`
    DELETE FROM sessions WHERE LEAST(idle_expires_at, COALESCE(revoked_at, idle_expires_at)) < ${cutoff}
  `;
  return deleted.count;
}
