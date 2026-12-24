/**
 * What the notify-me form (plan 9.5, design 7.2) and the route it posts to both know. No server
 * code, since the form runs in the browser.
 */

/**
 * What somebody agrees to who signs up: one email, when the game launches. Every sign-up keeps the
 * version it was given with (`notify_signups.consent_version`), so the words of a version never
 * change: new words are a new version, and the old ones stay here.
 */
export const NOTIFY_CONSENTS: Readonly<Record<number, (game: string) => string>> = {
  1: (game) => `We’ll email you once, when ${game} launches. Unsubscribe any time.`,
};

/** The version the form shows. */
export const NOTIFY_CONSENT_VERSION = 1;

/** The sentence the form shows. */
export const notifyConsent = (game: string): string =>
  NOTIFY_CONSENTS[NOTIFY_CONSENT_VERSION]?.(game) ?? '';

/** The form's name with the bot check: a token made for another form is refused. */
export const NOTIFY_ACTION = 'notify_me';

/** The id of the form's field, and of what takes its place: an address that ends in it leads there. */
export const NOTIFY_FIELD_ID = 'notify-email';

/** The page's parameter after a sign-up that has to be sent again: `?notify=again`. */
export const NOTIFY_PARAM = 'notify';
export const NOTIFY_AGAIN = 'again';

/** What the route answers. The form has words for each, and none says who is on a list. */
export type NotifyAnswer =
  | { status: 'sent' }
  | { status: 'bad_email' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  /** The bot check said no, or its token was used already. */
  | { status: 'bot_check' }
  /** The bot check could not be asked: our side, not the visitor's. */
  | { status: 'unavailable' }
  /** The game launched or left the store while the page was open, or its consent is no longer ours. */
  | { status: 'stale' };
