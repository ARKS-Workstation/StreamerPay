import type { CompanyIdentity } from '@sp/config';

import { checkDraft, type DraftProblemKind } from '../draft-check';
import { fillSlots, slotsIn, type SlotValues } from '../slots';
import type { NoteEmailProps } from './note';

/** What a nudge leads with (plan 11.4, T32): their own money, a specific fix, or something new. */
export type NudgeLead = 'money' | 'fix' | 'opportunity';

/**
 * What a nudge says. The texts are written with slots, by a founder or the model; code fills them.
 * The send job checks the words (`checkNudge`) and lays them out itself (`nudgeNote`), so nothing
 * but what was checked goes out as a nudge.
 */
export interface NudgeWords {
  leadsWith: NudgeLead;
  /** The slot that holds it, in the subject or the first paragraph. Not for a fix to paste. */
  leadSlot?: string;
  subject: string;
  preheader: string;
  /** Two to five (design 10.2). */
  paragraphs: readonly string[];
  /** The fix itself, for them to paste (plan 10.4). Code writes it: it holds a link and a code. */
  paste?: string;
  button: { label: string; href: string };
  /** The first name of the founder who approved the words. */
  signature: string;
  values: SlotValues;
}

export interface NudgeCheck {
  /** What it leads with is there, in its first lines; money is more than none. */
  leadFilled: boolean;
  /** The rules of plan 11.5 that it breaks. */
  problems: DraftProblemKind[];
}

function leadFilled({ leadsWith, leadSlot, subject, paragraphs, paste, values }: NudgeWords) {
  if (leadsWith === 'fix' && paste?.trim()) return true;
  if (!leadSlot || !slotsIn(`${subject} ${paragraphs[0] ?? ''}`).includes(leadSlot)) return false;
  const value = values[leadSlot] ?? '';
  return leadsWith === 'money' ? /[1-9]/.test(value) : value.trim() !== '';
}

/** The words of an email that code fills and lays out. */
export type FilledWords = Pick<
  NudgeWords,
  'subject' | 'preheader' | 'paragraphs' | 'paste' | 'button' | 'values'
>;

/**
 * The rules of plan 11.5 that the words of an email break: every figure in a slot, every link ours.
 * The values and the text to paste are code's, so figures may stand there, but no link of somebody
 * else: a value can hold what a stranger wrote, such as the title of a stream. Throws a `SlotError`
 * for a slot that code gave no value.
 */
export function wordingProblems(
  words: FilledWords,
  /** PUBLIC_ORIGIN, and every host that is ours. */
  { origin, ourHosts }: { origin: string; ourHosts: readonly string[] },
): DraftProblemKind[] {
  const { subject, preheader, paragraphs, paste = '', button, values } = words;
  const written = [subject, preheader, ...paragraphs, button.label];
  // Every slot that code has given a value is one that this message may have.
  const ownSlots = Object.keys(values);
  const problems = new Set(
    written.flatMap((text) => checkDraft(text, { ourHosts, ownSlots })).map(({ kind }) => kind),
  );
  if (problems.size === 0) {
    const site = new URL(origin).origin;
    const filled = [...written.map((text) => fillSlots(text, values)), paste];
    const foreign = filled.some((text) =>
      // Our own links are https links, but for a copy of the site on this machine.
      checkDraft(text.replaceAll(site, `https://${ourHosts[0] ?? ''}`), { ourHosts }).some(
        ({ kind }) => kind === 'link',
      ),
    );
    if (foreign || new URL(button.href).origin !== site) problems.add('link');
  }
  return [...problems];
}

/**
 * Checks a nudge's words for the message gate (`canSendNudge` in @sp/domain): what it leads with,
 * and the rules above.
 */
export const checkNudge = (
  words: NudgeWords,
  hosts: { origin: string; ourHosts: readonly string[] },
): NudgeCheck => ({ leadFilled: leadFilled(words), problems: wordingProblems(words, hosts) });

/** A nudge as a Note (design 10.2), its slots filled. */
export function nudgeNote(
  words: NudgeWords,
  frame: { company: CompanyIdentity; origin: string; unsubscribeUrl: string | null },
): NoteEmailProps {
  const { company, origin, unsubscribeUrl } = frame;
  if (!unsubscribeUrl) throw new Error('a nudge carries an unsubscribe link');
  const fill = (text: string) => fillSlots(text, words.values);
  return {
    company,
    origin,
    subject: fill(words.subject),
    preheader: fill(words.preheader),
    paragraphs: words.paragraphs.map(fill),
    ...(words.paste ? { paste: words.paste } : {}),
    button: words.button,
    signature: words.signature,
    unsubscribeUrl,
  };
}
