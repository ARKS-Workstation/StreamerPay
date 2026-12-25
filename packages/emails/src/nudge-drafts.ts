import type { VariantText } from './lead-drafts';
import { LINK_FIX_DRAFTS, LINK_FIX_SLOTS } from './link-fix-drafts';
import { newsSlots, slotsNeeded } from './news-drafts';

/**
 * The first drafts of the emails that a streamer gets when a series of theirs has stopped, or when
 * nobody has bought a game after three streams (plan 11.4, T33, P24; design 10.2 Note). They are
 * seeded as `message_variants` rows in status draft (migration 0151), and a founder approves or
 * rewrites them in the console before one is sent (11.6). A text to paste stands under each, and
 * code writes it. `checkVariant` holds them to plan 11.5 as it does the lead drafts.
 */

/** After a series that sold: what it has brought them, and the next game. */
export const STALL_SOLD_DRAFT: VariantText = {
  step: 'stall_sold',
  subject: 'Your {{game}} series has brought you {{series_earnings}}',
  preheader: 'Next up could be {{next_game}}. Your link is ready.',
  body: [
    'Hi,',
    'Your streams and videos of {{game}} have brought you {{series_earnings}} so far, from {{series_sales}}. Viewers can still buy through your link.',
    'Looking for something new? Next up could be {{next_game}}. Your code works there too, and you get {{creator_share}} of each sale after sales tax and card fees.',
    'Here’s a text for your chat, with your link:',
  ].join('\n\n'),
};

/** After a series without a sale we could speak of: the next game alone. */
export const STALL_NEXT_DRAFT: VariantText = {
  step: 'stall_next',
  subject: 'Next up: {{next_game}}?',
  preheader: 'Your code works there too, and your link is ready.',
  body: [
    'Hi,',
    'You’ve shown your viewers {{game}}. If you want something new, next up could be {{next_game}}.',
    'Your code works there too, and you get {{creator_share}} of each sale after sales tax and card fees.',
    'Here’s a text for your chat, with your link:',
  ].join('\n\n'),
};

/** The slots of these two, and of no other email. */
export const STALL_SLOTS = ['game', 'next_game'] as const;
/** Those that only a series with sales has. */
export const STALL_MONEY_SLOTS = ['series_earnings', 'series_sales'] as const;

/** The step of the email after three streams or videos without a sale. */
export const NO_SALE_STEP = 'no_sale';

/**
 * After three streams or videos without a sale: how their links are doing, and a tip. The approved
 * wordings of this step are the bank that the tip comes from, one in each (11.4).
 */
export const NO_SALE_DRAFTS: readonly VariantText[] = [
  {
    step: NO_SALE_STEP,
    subject: 'We checked your links, and here’s a tip',
    preheader: '{{link_check}}',
    body: [
      'Hi,',
      '{{link_check}}',
      'A tip: pin your link in chat, and say your code out loud now and then. Whoever comes in late hasn’t heard it yet.',
      'Here’s a text to pin:',
    ].join('\n\n'),
  },
  {
    step: NO_SALE_STEP,
    subject: 'A look at your links, and one thing to try',
    preheader: '{{link_check}}',
    body: [
      'Hi,',
      '{{link_check}}',
      'One thing to try: put your code in the title of your next stream. Everybody sees a title, and a code is easy to type in at the checkout.',
      'Here’s a text for your chat and your descriptions:',
    ].join('\n\n'),
  },
  {
    step: NO_SALE_STEP,
    subject: 'How your links are doing',
    preheader: '{{link_check}}',
    body: [
      'Hi,',
      '{{link_check}}',
      'One thing that’s easy to miss: only the first lines of a description show before somebody opens it. Put your link at the very top, and in your About section too.',
      'Here’s a text for both:',
    ].join('\n\n'),
  },
];

/** The slot of that email, and of no other. */
export const NO_SALE_SLOTS = ['link_check'] as const;

const OWN_SLOTS: Readonly<Record<string, readonly string[]>> = {
  [LINK_FIX_DRAFTS.youtube.step]: LINK_FIX_SLOTS,
  [LINK_FIX_DRAFTS.twitch.step]: LINK_FIX_SLOTS,
  [STALL_SOLD_DRAFT.step]: [...STALL_SLOTS, ...STALL_MONEY_SLOTS],
  [STALL_NEXT_DRAFT.step]: STALL_SLOTS,
  [NO_SALE_STEP]: NO_SALE_SLOTS,
};

/** The slots that the emails of a step have beside those of any message (`SLOTS`). */
export const ownSlotsOf = (step: string): readonly string[] =>
  (Object.hasOwn(OWN_SLOTS, step) && OWN_SLOTS[step]) || newsSlots(step);

/** The slots that the body of a step must have: a look at the links is half of the email about them. */
export const bodySlotsOf = (step: string): readonly string[] =>
  step === NO_SALE_STEP ? NO_SALE_SLOTS : slotsNeeded(step);

/** What the emails about a series lead with: what it has brought them, or the next game. */
export const STALL_LEADS = { sold: 'series_earnings', next: 'next_game' } as const;

/**
 * The slot that the subject or the first paragraph of a step must have. The message gate asks for it
 * there (T32), so a wording without it would be approved and never sent. Null for an email that leads
 * with the text to paste, which code writes, and for what is no nudge.
 */
export const leadSlotOf = (step: string): string | null =>
  step === STALL_SOLD_DRAFT.step
    ? STALL_LEADS.sold
    : step === STALL_NEXT_DRAFT.step
      ? STALL_LEADS.next
      : null;
