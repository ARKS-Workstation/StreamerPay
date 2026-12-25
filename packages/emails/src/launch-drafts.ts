import type { VariantText } from './lead-drafts';

/**
 * The first drafts of what goes out when a game goes on sale (plan 9.5, 11.2 E3; design 10.2): the one
 * email to whoever asked to hear of it, as a Launch, with the code of the streamer who brought them or
 * without one, and E3 to leads, as a Note. They are seeded as `message_variants` rows in status draft
 * (migration 0194), which a founder approves or rewrites in the console before one is sent (11.6).
 */

/** To somebody whom a streamer brought: the button under it applies the code. */
export const LAUNCH_CODE_DRAFT: VariantText = {
  step: 'launch_code',
  subject: '{{game}} is out',
  preheader: 'You asked us to tell you.',
  body: '{{game}} is on sale now, and this is the one email you asked us for. Code {{code}} takes {{code_discount}} off the price. The streamer behind the code earns a commission when you buy with it.',
};

/** To somebody who came by themselves, or whose streamer has no code any more. */
export const LAUNCH_DRAFT: VariantText = {
  step: 'launch',
  subject: '{{game}} is out',
  preheader: 'You asked us to tell you.',
  body: '{{game}} is on sale now, and this is the one email you asked us for. If you have a streamer’s code, it takes {{code_discount}} off the price.',
};

/** E3 at a launch, for leads who had none at a playtest. */
export const E3_LAUNCH_DRAFT: VariantText = {
  step: 'e3_launch',
  subject: '{{game}} is out',
  preheader: 'Viewers can buy it with your code now.',
  body: [
    'Hi,',
    '{{game}} is on sale now. Viewers who buy it with a streamer’s code pay {{code_discount}} less, and the streamer gets {{creator_share}} of each sale after sales tax and card fees.',
    'Sign in with the Twitch or YouTube account you stream from, and you get your own code. If your channel is at least a month old and active, you also get a copy of the game to stream, for free.',
    'This is our last email unless you sign in or write back.',
  ].join('\n\n'),
};
