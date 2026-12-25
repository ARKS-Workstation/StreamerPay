import type { VariantText } from './lead-drafts';
import type { LaunchWords } from './playtest';
import { termSlotValues, type SlotValues } from './slots';
import { paragraphsOf } from './templates/lead-note';

/**
 * The one email to whoever asked to hear when a game launches (plan 9.5; design 10.2 Launch): the
 * words that a founder approved, and a button to the game's page, with the code of the streamer who
 * brought them applied there.
 */
export interface LaunchNews {
  /** The game's name. */
  game: string;
  /** Null when no streamer brought them, or none whose code a buyer can use. */
  code: string | null;
}

/** What the slots of a launch email fill with. */
export const launchValues = ({ game, code }: LaunchNews): SlotValues => ({
  ...termSlotValues(),
  game,
  ...(code ? { code } : {}),
});

export const launchWords = (
  wording: Omit<VariantText, 'step'>,
  news: LaunchNews,
  /** The game's page, with the code in its address when there is one. */
  gameUrl: string,
): LaunchWords => ({
  subject: wording.subject,
  preheader: wording.preheader,
  paragraphs: paragraphsOf(wording.body),
  button: {
    label: news.code ? 'Get it with code {{code}}' : 'See it in the store',
    href: gameUrl,
  },
  values: launchValues(news),
});
