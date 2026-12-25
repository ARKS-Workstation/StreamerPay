/**
 * What the sign-in form (plan 6.1 step 2, design 7.2) and the routes it posts to both know. No
 * server code, since the form runs in the browser.
 */

/** Where an address is posted to be sent a code, and where the code is posted. */
export const SEND_CODE_PATH = '/sign-in/email';
export const ENTER_CODE_PATH = '/sign-in/code';

/** The form's name with the bot check: a token made for another form is refused. */
export const SIGN_IN_ACTION = 'sign_in';

/**
 * The page's parameter once a code went out: the code's ID, so that a reload asks for that code
 * again. A phone often drops a page while its reader is in their mail.
 */
export const SENT_PARAM = 'sent';
/** Its value when an address has to be sent again: the browser sent it before the script ran. */
export const SENT_AGAIN = 'again';
/** The parameter beside it after a wrong code that the browser sent by itself. */
export const WRONG_PARAM = 'wrong';

/** What asking for a code is answered. */
export type SendCodeAnswer =
  /** The same whether the address has an account, has none or gets no mail: its owner finds out. */
  | { status: 'sent'; id: string }
  | { status: 'bad_email' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  /** The bot check said no, or its token was used already. */
  | { status: 'bot_check' }
  /** The bot check could not be asked: our side, not the visitor's. */
  | { status: 'unavailable' }
  /** The code that this one was to replace is deleted, and its address with it. */
  | { status: 'stale' };

/** What typing a code is answered. */
export type EnterCodeAnswer =
  | { status: 'signed_in' }
  | { status: 'wrong'; triesLeft: number }
  /** It was used, ran out of time or of tries, or there is none: a new one has to be asked for. */
  | { status: 'ended' }
  | { status: 'rate_limited'; retryAfterSeconds: number };
