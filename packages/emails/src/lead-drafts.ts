/**
 * The founders' first drafts of E1 and E2 (plan 11.2, P21, P25; design 9 voice, 10.2 Note). They
 * are seeded as `message_variants` rows in status draft (migration 0026), which a founder approves
 * or rewrites in the console before anything is sent (M1a.16, M1a.17). Every figure is a slot
 * (plan 11.5); `checkVariant` holds each draft to the validator.
 */

/** A variant's wording, as `message_variants` stores it (plan 11.6). */
export interface VariantText {
  /** The step it is sent at: `e1`, `e2`, a nudge or service template name. */
  step: string;
  subject: string;
  /** One sentence that adds to the subject (design 10.1). */
  preheader: string;
  /** Two to five short paragraphs, separated by a blank line (design 10.2 Note). */
  body: string;
}

/** The one button of E1-E3 (design 10.2), to `/join` with the signed lead token (plan 11.2). */
export const SIGN_IN_BUTTON = 'Sign in with Twitch or YouTube';

/** What the lead form promised, word for word (the form the leads filled in; owners, 8 Dec 2026). */
export const FORM_PROMISE =
  'We will reach out to you with a prospect of revenue from your streams.';

/**
 * E1, day 0: quotes the form's promise and the date they filled it in, gives the horror per-sale
 * example in the T20 wording, says it is free to join, and has one button.
 */
export const E1_DRAFT: VariantText = {
  step: 'e1',
  subject: 'About the revenue from your streams',
  preheader:
    'You get {{creator_share}} of each sale after sales tax and card fees, and it’s free to join.',
  body: [
    'Hi,',
    `On {{form_date}} you filled in our form, and we promised: “${FORM_PROMISE}” This is that email.`,
    'We make games, and we pay streamers to sell them. Play one on stream with your own code, and you get {{creator_share}} of each sale after sales tax and card fees. On our horror game that’s about {{per_sale.horror}} a copy.',
    'It’s free to join. Sign in with Twitch or YouTube and your code and links are ready in about a minute.',
  ].join('\n\n'),
};

/** E2, day 4: one new angle, build your launch list now, credited to you. */
export const E2_DRAFT: VariantText = {
  step: 'e2',
  subject: 'Start your launch list now',
  preheader: 'Every viewer who signs up through your link is credited to you.',
  body: [
    'Hi,',
    'Our games aren’t out yet, and that’s your head start. Sign in today and you get a link your viewers can use to say “notify me at launch.”',
    'Everyone who signs up through your link is credited to you. When the game launches, we email them your link, with your code on it. You get {{creator_share}} of each sale after sales tax and card fees made with your code.',
    'Signing in is free and takes about a minute.',
  ].join('\n\n'),
};

/** The lead drafts, in sending order. */
export const LEAD_DRAFTS: readonly VariantText[] = [E1_DRAFT, E2_DRAFT];
