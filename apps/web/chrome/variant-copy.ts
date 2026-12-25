import type { Variant, VariantStatus } from '@sp/db';
import type { VariantProblem } from '@sp/emails';

/** What each step is, in the order the console lists them (plan 11.2 to 11.4). */
const STEP_NAMES: Readonly<Record<string, string>> = {
  e1: 'E1, day 0',
  e2: 'E2, day 4',
  e3_playtest: 'E3, at the first playtest',
  e3_launch: 'E3, at a launch',
  reply_sign_in: 'Sign-in reply, when they want in',
  missing_link_video: 'Missing link, on a video',
  missing_link_stream: 'Missing link, after a stream',
  no_sale: 'Three streams without a sale, one tip in each',
  stall_sold: 'A series that stopped, with sales',
  stall_next: 'A series that stopped, without a sale',
  playtest_invite: 'Playtest invitation, to creators',
  launch_code: 'Launch email, with a streamer’s code',
  launch: 'Launch email, without a code',
};
export const stepName = (step: string): string => STEP_NAMES[step] ?? step.replaceAll('_', ' ');
export const stepOrder = (step: string): number => {
  const at = Object.keys(STEP_NAMES).indexOf(step);
  return at === -1 ? Object.keys(STEP_NAMES).length : at;
};

/** Which of the values in a preview are examples, by what its slots are filled with. */
export const exampleNote = (slots: readonly string[]): string | null =>
  slots.includes('form_date')
    ? 'The form date is an example; each lead gets their own.'
    : slots.includes('title')
      ? 'The title is an example; each email has its own.'
      : slots.includes('playtest_end')
        ? 'The game and the day are examples. The email has the game’s key art on top.'
        : slots.includes('code')
          ? 'The game and the code are examples. The email has the game’s key art on top.'
          : slots.includes('next_game')
            ? 'The games and the sales are examples; each email has its streamer’s own.'
            : slots.includes('link_check')
              ? 'What it says of their links is an example; each email has its streamer’s own.'
              : slots.includes('game')
                ? 'The game is an example.'
                : null;

export const STATUS_LABEL: Readonly<Record<VariantStatus, string>> = {
  draft: 'Draft',
  approved: 'Approved',
  retired: 'Retired',
};

/** What its emails led to (plan 11.6): "42 sends · 12% fast signals · 5% harm", or null before any. */
export function variantResults(
  variant: Pick<Variant, 'sends' | 'fastSignals' | 'harms' | 'pauses'>,
): string | null {
  const { sends, fastSignals, harms, pauses } = variant;
  if (sends === 0) return null;
  const share = (count: number) => `${Math.round((count / sends) * 100)}%`;
  return [
    `${sends} ${sends === 1 ? 'send' : 'sends'}`,
    `${share(fastSignals)} fast signals`,
    `${share(harms)} harm`,
    // Only a creator can pause, and most steps go to leads.
    ...(pauses > 0 ? [`${share(pauses)} paused`] : []),
  ].join(' · ');
}

/** What the draft check found, in words that follow "a slot name: " or start a line. */
export const PROBLEM_WORDS: Readonly<Record<VariantProblem['kind'], string>> = {
  digit: 'a figure outside a slot',
  currency_sign: 'a currency sign',
  percent_sign: 'a percent sign',
  number_word: 'a number written out',
  money_word: 'an amount of money written out',
  link: 'a link that isn’t ours',
  unknown_slot: 'a slot there is no value for',
  malformed_slot: 'a broken slot',
  joined_slot: 'a slot joined to the text around it',
  hidden_character: 'a hidden character',
  lookalike: 'a letter from another alphabet',
  paragraphs: 'a Note needs two to five paragraphs',
  one_paragraph: 'this email has one paragraph',
  missing_slot: 'this email needs the slot',
};

/** One line a founder can act on: "Body: a figure outside a slot, “3”". */
export function describeProblem(problem: VariantProblem): string {
  const field = problem.field.charAt(0).toUpperCase() + problem.field.slice(1);
  const what = PROBLEM_WORDS[problem.kind];
  if (problem.kind === 'paragraphs' || problem.kind === 'one_paragraph') {
    return problem.found === 'no preheader'
      ? `${field}: none yet`
      : `${field}: ${what}, not ${problem.found.replace(' paragraphs', '')}`;
  }
  return `${field}: ${what}, “${problem.found}”`;
}

/** Design 7.2: why Approve is off. */
export const FULL_REASON = 'Retire one first: at most 3 approved per step.';
