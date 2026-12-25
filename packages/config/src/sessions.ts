import { RETENTION_DAYS } from './retention';

/**
 * Cookie-session limits (plan 3.4 Auth). Proposed defaults: the plan names an own session table
 * but no lifetimes, so these are recorded in docs/PROGRESS.md for owner sign-off. A session ends
 * at whichever comes first: no request for the idle time, or the absolute time after sign-in.
 */
export const SESSION_METHODS = ['email_code', 'twitch', 'google', 'passkey'] as const;

/** How a session was signed in: a buyer's email code, a creator's OAuth, a founder's passkey. */
export type SessionMethod = (typeof SESSION_METHODS)[number];

export interface SessionPolicy {
  idleSeconds: number;
  absoluteSeconds: number;
}

const DAY = 86_400;

export const SESSION_POLICIES: Readonly<Record<SessionMethod, SessionPolicy>> = {
  email_code: { idleSeconds: 7 * DAY, absoluteSeconds: 30 * DAY },
  twitch: { idleSeconds: 7 * DAY, absoluteSeconds: 30 * DAY },
  google: { idleSeconds: 7 * DAY, absoluteSeconds: 30 * DAY },
  // The ops console moves money: a short idle time and a working day at most.
  passkey: { idleSeconds: 30 * 60, absoluteSeconds: 12 * 3600 },
};

/** A session's last use is written at most this often, so reads stay cheap. */
export const SESSION_TOUCH_SECONDS = 60;

/** Ended sessions (expired or revoked) are deleted this long after they ended. */
export const SESSION_RETENTION_DAYS = RETENTION_DAYS.sessions;

/**
 * What could hand an account to somebody else, such as a new address for it, takes a sign-in with
 * its platform that is no older than this: a copied cookie alone is not enough (plan 13, where P10
 * asks the same for new bank details).
 */
export const FRESH_SIGN_IN_SECONDS = 15 * 60;
