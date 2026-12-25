/**
 * Lifetimes the emails state (design 10.2). Proposed defaults: the plan names neither, so they are
 * recorded in docs/PROGRESS.md for owner sign-off. The templates read these, so what an email says
 * and what the server enforces cannot drift apart.
 */

/** How long a buyer's sign-in code works (design 10.2 Code: "It expires in 10 minutes"). */
export const SIGN_IN_CODE_SECONDS = 10 * 60;

/** How many wrong tries end a code (the database holds this number too, migration 0170). */
export const SIGN_IN_CODE_TRIES = 5;

/** How long a link in a Confirm email works (design 10.2 Confirm: "24 hours (default)"). */
export const CONFIRM_LINK_SECONDS = 24 * 3600;
