/**
 * The game API's lifetimes and limits (plan 8). The contract (`@sp/api-contract`), the api and the
 * database checks all read these, so what the game is told and what the server does cannot drift
 * apart. A number the plan proposes names its proposal; the others are proposed defaults, recorded
 * in docs/PROGRESS.md for owner sign-off.
 */

/**
 * The letters of an activation's user code (design Appendix B 6, RFC 8628 6.1): 20 consonants, so
 * no letter is mistaken for a digit and no code spells a word.
 */
export const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';

/** Letters in a user code (plan 8.2: "8-character user code"). */
export const USER_CODE_LENGTH = 8;

/** How long an activation waits for a person to approve it. */
export const DEVICE_CODE_SECONDS = 15 * 60;

/** How long a game waits between two polls (RFC 8628 3.2: 5 seconds when nothing else is said). */
export const DEVICE_CODE_POLL_SECONDS = 5;

/**
 * How much sooner than the interval a poll may arrive before it gets `slow_down`: two polls sent 5
 * seconds apart can arrive closer together, and one `slow_down` makes the player wait longer.
 */
export const DEVICE_CODE_POLL_LEEWAY_SECONDS = 1;

/**
 * How long a game has to pick up its licence once a person has approved it, even when the code runs
 * out in that time: whoever reads "Approved" must not find the game asking again.
 */
export const DEVICE_CODE_PICKUP_SECONDS = 5 * 60;

/** Device codes are kept this long after they expire, so a late poll or visit hears why. */
export const DEVICE_CODE_RETENTION_HOURS = 24;

/** How long a licence token lets a game play offline (PROPOSED P11: 30 days). */
export const LICENCE_TOKEN_DAYS = 30;

/** A game that is online refreshes its licence token once it is older than this (P11: a day). */
export const LICENCE_REFRESH_AFTER_HOURS = 24;

/**
 * How long a refresh token waits to be used. Each use gives a new one, so only a game that nobody
 * has opened online for a year has to be activated again.
 */
export const REFRESH_TOKEN_DAYS = 365;

/** Active devices per entitlement (PROPOSED P11). The database enforces it too. */
export const MAX_ACTIVE_DEVICES = 3;

/**
 * On more computers than this one copy looks shared (plan 13), and the founders hear of it. Someone
 * may remove a device whenever they like, and it plays on without a connection for up to 30 days, so
 * the limit above does not stop a copy from going around. Twice as many as may be active is room for
 * anybody who changes every computer they have within a month.
 */
export const SHARED_COPY_DEVICES = 2 * MAX_ACTIVE_DEVICES;

/** How long sessions, events and crash logs may wait on a device for a connection (plan 8.3). */
export const OFFLINE_QUEUE_DAYS = 30;

/** A running session sends a heartbeat this often (plan 8.2: "every minute"). */
export const HEARTBEAT_SECONDS = 60;

/** How long a download's presigned URL works (PROPOSED P7). */
export const DOWNLOAD_URL_MINUTES = 15;

/**
 * Whether players fetch a build at the CDN hostname of its bucket, or at the bucket itself.
 * PROPOSED P34 is the bucket itself. Until the owners sign that off, it is the CDN hostname (plan
 * 3.6).
 */
export const BUILDS_AT_CDN: boolean = true;

/**
 * How long a signed manifest is good for (plan 8.4 asks for an end and names none). A game refuses
 * it afterwards, so a release that is still the newest after this long is signed again.
 */
export const MANIFEST_VALID_DAYS = 365;

/** The console asks for a new signature this long before a manifest that players have expires. */
export const MANIFEST_RENEW_DAYS = 30;

/** If nobody has signed it by then, the founders hear of it once more this long before its end. */
export const MANIFEST_LAST_DAYS = 7;

/** The largest crash log the server takes; the plan asks for a cap and names no size (8.2). */
export const CRASH_LOG_MAX_BYTES = 5 * 1024 * 1024;

/** How long a game has to start sending a crash log once it has the URL, as for a download (P7). */
export const CRASH_UPLOAD_MINUTES = 15;

/** How often a badge asks for new sale events (plan 8.2: "every 30 seconds (default)"). */
export const BADGE_POLL_SECONDS = 30;

/** How many sale events one answer to a badge holds; the rest come with the next. */
export const BADGE_EVENTS_AT_ONCE = 50;

/** The badge panel's opacity in percent (design 8.4, Appendix B 2: below 80% its text fails). */
export const BADGE_OPACITY = { min: 80, default: 90, max: 100 } as const;

/** How long an answer is kept for a request repeated with the same `Idempotency-Key` (plan 8.1). */
export const IDEMPOTENCY_HOURS = 24;
