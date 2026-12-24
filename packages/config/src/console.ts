/**
 * Ops-console sign-in (plan 3.4 Auth, 3.9). Proposed defaults, recorded in docs/PROGRESS.md for
 * owner sign-off: a registration link (an invite or a recovery link) works once, within a day; a
 * WebAuthn challenge works once, within five minutes.
 */
export const CONSOLE_LINK_SECONDS = 24 * 3600;

export const WEBAUTHN_CHALLENGE_SECONDS = 5 * 60;

/** Every founder registers at least this many passkeys (3.9); the console asks for a second. */
export const MIN_FOUNDER_PASSKEYS = 2;

/**
 * How long a release token works (plan 8.4; proposed default, for owner sign-off): a founder makes
 * one in the console for `release-cli`, which cannot use a passkey. It lasts one working day, so
 * that a large build has time to upload.
 */
export const RELEASE_TOKEN_HOURS = 8;
