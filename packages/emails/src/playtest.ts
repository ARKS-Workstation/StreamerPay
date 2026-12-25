import type { CompanyIdentity } from '@sp/config';

import type { VariantText } from './lead-drafts';
import { fillSlots, termSlotValues, type SlotValues } from './slots';
import type { EmailPicture, LaunchEmailProps } from './templates/launch';
import { paragraphsOf } from './templates/lead-note';
import type { FilledWords } from './templates/nudge';

/**
 * What creators who have a playtest build hear of the playtest (T36, Game Licence 10.6): that it is
 * open and when it ends, that this day has moved, and that it ended sooner than we told them. Each
 * is a Launch (design 10.2). A founder approves the words of the invitation. Code has those of the
 * other two, which put right a day that we gave, whether or not anybody approved a wording.
 */

/** What an email in the Launch layout says; the game's name stands above it. */
export type LaunchWords = Omit<FilledWords, 'paste'>;

export interface Playtest {
  /** The game's name. */
  game: string;
  endsAt: Date;
}

/** "March 21 at 18:00 UTC", with a year that is not this one: we cannot know the reader's zone. */
export function playtestMoment(at: Date, now: Date): string {
  const day = at.toLocaleDateString('en-US', {
    ...{ month: 'long', day: 'numeric', timeZone: 'UTC' },
    ...(at.getUTCFullYear() === now.getUTCFullYear() ? {} : { year: 'numeric' }),
  });
  return `${day} at ${at.toISOString().slice(11, 16)} UTC`;
}

/** What the slots of an email about a playtest fill with. */
export const playtestValues = ({ game, endsAt }: Playtest, now: Date): SlotValues => ({
  ...termSlotValues(),
  game,
  playtest_end: playtestMoment(endsAt, now),
});

const getBuild = (libraryUrl: string) => ({ label: 'Get the playtest build', href: libraryUrl });

/** The invitation, in an approved wording. */
export const playtestInviteWords = (
  wording: Omit<VariantText, 'step'>,
  playtest: Playtest,
  { now, libraryUrl }: { now: Date; libraryUrl: string },
): LaunchWords => ({
  subject: wording.subject,
  preheader: wording.preheader,
  paragraphs: paragraphsOf(wording.body),
  button: getBuild(libraryUrl),
  values: playtestValues(playtest, now),
});

/** That its end has moved, from what they were told last. */
export const playtestMovedWords = (
  { toldEnd, ...playtest }: Playtest & { toldEnd: Date },
  { now, libraryUrl }: { now: Date; libraryUrl: string },
): LaunchWords => ({
  subject: 'The {{game}} playtest now ends {{playtest_end}}',
  preheader: 'We told you {{told_end}} before.',
  paragraphs: [
    'The end of the playtest has moved. Your build works until {{playtest_end}}, not until {{told_end}}.',
  ],
  button: getBuild(libraryUrl),
  values: { ...playtestValues(playtest, now), told_end: playtestMoment(toldEnd, now) },
});

/** That it ended before the day they were told. */
export const playtestOverWords = (
  playtest: Playtest,
  { now, libraryUrl }: { now: Date; libraryUrl: string },
): LaunchWords => ({
  subject: 'The {{game}} playtest is over',
  preheader: 'It ended sooner than we told you.',
  paragraphs: [
    'The playtest ended {{playtest_end}}, sooner than we told you, so its build stops working. Thanks for playing. The finished game comes to your library when it’s out.',
  ],
  button: { label: 'Open your library', href: libraryUrl },
  values: playtestValues(playtest, now),
});

/** Such an email as a Launch, its slots filled. */
export function launchEmail(
  words: LaunchWords,
  { game, keyArt }: { game: string; keyArt: EmailPicture | null },
  frame: { company: CompanyIdentity; origin: string; unsubscribeUrl: string | null },
): LaunchEmailProps {
  const { company, origin, unsubscribeUrl } = frame;
  if (!unsubscribeUrl) throw new Error('news about a game carries an unsubscribe link');
  const [paragraph, ...more] = words.paragraphs;
  if (!paragraph || more.length > 0)
    throw new RangeError('a Launch has one paragraph (design 10.2)');
  const fill = (text: string) => fillSlots(text, words.values);
  return {
    ...{ company, origin, game, keyArt, unsubscribeUrl },
    subject: fill(words.subject),
    preheader: fill(words.preheader),
    paragraph: fill(paragraph),
    button: { ...words.button, label: fill(words.button.label) },
  };
}
