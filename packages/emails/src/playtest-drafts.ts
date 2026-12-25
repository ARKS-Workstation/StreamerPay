import type { VariantText } from './lead-drafts';

/**
 * The first drafts of what goes out when a founder has us tell people of a playtest (plan 11.2 E3,
 * T36; design 10.2): E3 to leads, as a Note, and the invitation to creators who have the build, as a
 * Launch. They are seeded as `message_variants` rows in status draft (migration 0078), which a
 * founder approves or rewrites in the console before one is sent (11.6). `checkVariant` holds them
 * to plan 11.5 as it does the other drafts.
 */

/**
 * E3, at the first playtest. It names no day: a lead gets no fourth email (T31), so nobody could
 * tell them when that day moves. The tiers decide who gets the build (plan 9.2), and it says so.
 */
export const E3_PLAYTEST_DRAFT: VariantText = {
  step: 'e3_playtest',
  subject: 'Play {{game}} before it’s out',
  preheader: 'The playtest is open, and streamers get the build free.',
  body: [
    'Hi,',
    '{{game}} is in playtest. That’s an early build that streamers get before anyone can buy it.',
    'Sign in with the Twitch or YouTube account you stream from. If your channel is at least a month old and active, the build will be in your library. It’s free, and you can stream it.',
    'You get your own code too. Once the game is out, you get {{creator_share}} of each sale after sales tax and card fees made with your code.',
    'This is our last email unless you sign in or write back.',
  ].join('\n\n'),
};

/** The invitation. It names the end of the playtest, and creators hear of it when that moves. */
export const PLAYTEST_INVITE_DRAFT: VariantText = {
  step: 'playtest_invite',
  subject: 'The {{game}} playtest is open',
  preheader: 'Your build is in your library.',
  body: 'Your playtest build is in your library. Play it, stream it, and reply to this email when something breaks. It works until {{playtest_end}}, when the playtest ends.',
};
