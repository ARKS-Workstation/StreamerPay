import { ASSISTANT } from './assistant';

/**
 * The route limits (plan 3.10), one table for every service. Proposed defaults: the plan names the
 * routes but no numbers, so these are recorded in docs/PROGRESS.md for owner sign-off. A request is
 * refused when any of its limits is used up in the current window.
 */
export interface Limit {
  limit: number;
  windowSeconds: number;
}

export interface RouteLimits {
  /** Per client IP (hashed). */
  ip?: Limit;
  /** Per account, or per email address or game install before there is an account (hashed). */
  account?: Limit;
}

export const ROUTE_LIMITS = {
  'email_code.send': { ip: { limit: 10, windowSeconds: 900 } },
  // Codes to one address. Counted once the bot check has passed, so that no script uses them up and
  // keeps their owner out.
  'email_code.address': { account: { limit: 5, windowSeconds: 900 } },
  // Tries at a code, by network alone. Whoever asked for a code is the only one who can try it, it
  // ends with the third wrong try, and an address gets five in this time: 15 guesses at most. A
  // limit by address would let a stranger keep its owner out with wrong guesses of their own.
  'email_code.verify': { ip: { limit: 30, windowSeconds: 900 } },
  // The notify-me form (9.5). A minute's window, as the form then says "Wait a minute" (design 7.2),
  // and room for viewers who share an address and sign up while their streamer asks them to.
  notify_me: { ip: { limit: 20, windowSeconds: 60 } },
  // What one network may send in all: each sign-up emails the address somebody typed.
  'notify_me.day': { ip: { limit: 200, windowSeconds: 86_400 } },
  // Emails to one address. Past it the form answers as ever and nothing more is sent.
  'notify_me.address': { account: { limit: 6, windowSeconds: 86_400 } },
  // Sign-ups of one network that count for a streamer (T57); the rest of a burst does not.
  'notify_me.counted': { ip: { limit: 20, windowSeconds: 3600 } },
  // A creator's new address (Creator Terms 26.6): each try emails the address somebody typed.
  'email_change.ask': {
    ip: { limit: 20, windowSeconds: 3600 },
    account: { limit: 10, windowSeconds: 86_400 },
  },
  // New bank details (plan 7.4): each of these sends an email. Counted for the sign-in,
  'payout_details.save': {
    ip: { limit: 20, windowSeconds: 3600 },
    account: { limit: 5, windowSeconds: 86_400 },
  },
  // and for the whole account, whose mailbox gets them all.
  'payout_details.emails': { account: { limit: 30, windowSeconds: 86_400 } },
  // Every try at them, also with those that we have: whoever hears that they are the same has guessed
  // the account. Counted for the sign-in, so that nobody else in the account can use up its tries.
  'payout_details.try': {
    ip: { limit: 40, windowSeconds: 3600 },
    account: { limit: 20, windowSeconds: 86_400 },
  },
  'activate.user_code': {
    ip: { limit: 20, windowSeconds: 900 },
    account: { limit: 20, windowSeconds: 900 },
  },
  // Starting an activation. The account is the game's install.
  'device_code.create': {
    ip: { limit: 60, windowSeconds: 900 },
    account: { limit: 10, windowSeconds: 900 },
  },
  // Over it, a poll gets slow_down, not rate_limited. How fast one device code may be polled
  // (RFC 8628) is kept on its own row, `device_codes.last_polled_at`, to the second.
  'device_code.poll': { ip: { limit: 600, windowSeconds: 60 } },
  // A game refreshes about once a day. The account is its install.
  'token.refresh': {
    ip: { limit: 300, windowSeconds: 60 },
    account: { limit: 20, windowSeconds: 3600 },
  },
  // What a game sends while it is played: the start, a heartbeat a minute and the end. The account
  // is a licence on one device.
  'play.session': { account: { limit: 60, windowSeconds: 60 } },
  // What it kept while it was offline, up to 100 sessions at a time.
  'play.batch': { account: { limit: 30, windowSeconds: 3600 } },
  // The chapters a creator reaches, up to 500 at a time.
  'play.events': { account: { limit: 120, windowSeconds: 3600 } },
  // Each lookup spends YouTube quota (10.2), one or two units.
  'channel_link.find': {
    ip: { limit: 60, windowSeconds: 3600 },
    account: { limit: 20, windowSeconds: 3600 },
  },
  'description_code.check': {
    ip: { limit: 30, windowSeconds: 3600 },
    account: { limit: 10, windowSeconds: 3600 },
  },
  // A video a streamer registers (10.2): one unit of YouTube quota each.
  'video.register': {
    ip: { limit: 60, windowSeconds: 3600 },
    account: { limit: 30, windowSeconds: 3600 },
  },
  'checkout.create': {
    ip: { limit: 20, windowSeconds: 3600 },
    account: { limit: 10, windowSeconds: 3600 },
  },
  // The page after the payment, which asks every few seconds until the money is confirmed. Each
  // time we ask Stripe.
  'checkout.status': {
    ip: { limit: 240, windowSeconds: 60 },
    account: { limit: 40, windowSeconds: 60 },
  },
  // Asking for a refund, confirming it, and telling us what is wrong (6.6). Somebody whose playtime
  // is missing tries again a few times.
  'refund.ask': {
    ip: { limit: 60, windowSeconds: 3600 },
    account: { limit: 30, windowSeconds: 3600 },
  },
  // Crash reports before the game is activated, when nobody vouches for the install: the account is
  // its ID. The second is for an activated device.
  'crash.upload': {
    ip: { limit: 30, windowSeconds: 3600 },
    account: { limit: 10, windowSeconds: 3600 },
  },
  'crash.licensed': { account: { limit: 30, windowSeconds: 3600 } },
  // A question to the AI assistant (14.1). What a person and everybody may ask in a day is counted
  // with the questions themselves (`ASSISTANT`); this only slows a script down.
  'assistant.ask': {
    ip: { limit: 60, windowSeconds: 900 },
    account: { limit: 10, windowSeconds: 60 },
  },
  // Those that the model gets to answer, by the address of the account. The questions go with an account
  // that is deleted, and whoever comes back to the same address has asked them all the same.
  'assistant.day': { account: { limit: ASSISTANT.questionsADay, windowSeconds: 86_400 } },
  // A message to support (14.1). Each new one is an item for the founders to read.
  'support.send': {
    ip: { limit: 30, windowSeconds: 86_400 },
    account: { limit: 10, windowSeconds: 86_400 },
  },
  'visit.log': { ip: { limit: 120, windowSeconds: 60 } },
  // A creator code typed in the store. Codes are public and a whole audience may share an address,
  // so it only stops a flood.
  'code.apply': { ip: { limit: 120, windowSeconds: 60 } },
  // The preview picture of a streamer's page. Drawing one keeps the server busy for a tenth of a
  // second, and there are as many as streamers. An app that shows one asks once and keeps it.
  'creator.preview': { ip: { limit: 60, windowSeconds: 60 } },
  // The replies to chat commands (9.8). A bot's few servers ask for every streamer who uses it, so
  // this only stops a flood; and it is per address alone, because a limit per code would let
  // anybody silence a streamer's commands.
  'chat.reply': { ip: { limit: 1200, windowSeconds: 60 } },
  // An overlay that shows its address, or its last ticket, for a new one (9.7). OBS opens one for each
  // scene that has it, all at once.
  'overlay.ticket': { ip: { limit: 120, windowSeconds: 60 } },
  // The pictures in a streamer's kit (9.9), two a game. Each is drawn when it is asked for.
  'kit.picture': { account: { limit: 120, windowSeconds: 600 } },
  // Test alerts of one streamer (9.7), who presses a few times while they set up OBS.
  'overlay.test': { account: { limit: 30, windowSeconds: 600 } },
  // Console passkey ceremonies (options and verification, sign-in and registration).
  'console.passkey': { ip: { limit: 30, windowSeconds: 900 } },
  // What `release-cli` asks the console: a few requests for each build.
  'console.releases': { ip: { limit: 60, windowSeconds: 900 } },
} as const satisfies Record<string, RouteLimits>;

export type RateLimitedRoute = keyof typeof ROUTE_LIMITS;

/**
 * How many downloads one licence can start, in the game and on the website together (plan 6.5). Not
 * in the table: `giveDownload` in `@sp/db` counts the links it gave, not the requests, so what is
 * refused or repeated uses nothing up. A game of 5 GB costs about 5 cents to send (3.6).
 */
export const DOWNLOADS_PER_LICENCE = { limit: 10, windowSeconds: 21_600 } as const satisfies Limit;

/**
 * How many chapters and checkpoints one licence can send in a day (plan 8.2). `recordChapters` in
 * `@sp/db` counts the rows, which stay for as long as somebody has the game: a limit on requests
 * alone let one free copy write a gigabyte an hour. A month without a connection still fits.
 */
export const CHAPTER_EVENTS_PER_LICENCE = {
  limit: 5000,
  windowSeconds: 86_400,
} as const satisfies Limit;
