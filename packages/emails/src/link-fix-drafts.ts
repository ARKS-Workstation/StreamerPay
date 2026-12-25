import type { VariantText } from './lead-drafts';

/**
 * The first drafts of the email about a missing link (plan 10.4, step 3; design 10.2 Note). They
 * are seeded as `message_variants` rows in status draft (migration 0093), and a founder approves or
 * rewrites them in the console before one is sent (11.6). The text to paste stands under them, and
 * code writes it. `checkVariant` holds them to plan 11.5 as it does the lead drafts.
 */

/** Under a video, whose description we can read. */
export const MISSING_LINK_VIDEO_DRAFT: VariantText = {
  step: 'missing_link_video',
  subject: 'Your link is missing on {{title}}',
  preheader: 'Paste it into the description, and sales from this video count for you.',
  body: [
    'Hi,',
    'We looked at the description of {{title}} and found no working link with your code. A viewer who buys without your link or your code doesn’t count for you.',
    'Already added it? Then you’re done, because we check again by ourselves.',
    'If not, paste this at the top of the description:',
  ].join('\n\n'),
};

/** After a stream. We can’t read a chat or an About section, only see that nobody came. */
export const MISSING_LINK_STREAM_DRAFT: VariantText = {
  step: 'missing_link_stream',
  subject: 'Nobody has used your link since {{title}}',
  preheader: 'Put it where your viewers see it before you go live again.',
  body: [
    'Hi,',
    'Nobody has come through your link since {{title}} started. A viewer who buys without your link or your code doesn’t count for you.',
    'Paste this in your chat and your About section before your next stream:',
  ].join('\n\n'),
};

/** The drafts by where a link is missing: on YouTube under a video, on Twitch after a stream. */
export const LINK_FIX_DRAFTS = {
  youtube: MISSING_LINK_VIDEO_DRAFT,
  twitch: MISSING_LINK_STREAM_DRAFT,
} as const satisfies Record<string, VariantText>;

export type LinkFixPlatform = keyof typeof LINK_FIX_DRAFTS;

/** Where the link is missing that emails of this step are about; null for any other step. */
export const linkFixPlatform = (step: string): LinkFixPlatform | null =>
  (Object.keys(LINK_FIX_DRAFTS) as LinkFixPlatform[]).find(
    (platform) => LINK_FIX_DRAFTS[platform].step === step,
  ) ?? null;

/** The slots that these emails have and no others: the title of the stream or the video, quoted. */
export const LINK_FIX_SLOTS = ['title'] as const;
