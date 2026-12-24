import { createHash } from 'node:crypto';

import type { Letter, LetterStart } from '@sp/db';
import { letterLine, letterText } from '@sp/domain';
import {
  checkDraft,
  fillSlots,
  ledgerSlotValues,
  recipientSlotValues,
  slotsIn,
  termSlotValues,
  type DraftProblem,
  type SlotValues,
} from '@sp/emails';

import { SIGNATURE } from './variants';

/**
 * An email that a founder writes to one person from the console (plan 11.3, P22): its slots filled
 * for that person, and what the draft check (11.5) says about it. The founder sees the email as it
 * goes out before they send it, and what they saw is what is sent (`seen`).
 */

/** The values of a letter's slots: the terms in force, and what holds for whoever gets it. */
export function letterValues({ formDate, figures }: LetterStart['facts'], now: Date): SlotValues {
  return {
    ...termSlotValues(),
    ...recipientSlotValues({ formDate: formDate ? new Date(`${formDate}T00:00:00Z`) : null, now }),
    ...(figures ? ledgerSlotValues(figures) : {}),
  };
}

export interface LetterProblem {
  field: 'subject' | 'text' | 'signature';
  /**
   * What the draft check found, `no_value` for a slot that has none for this person, `no_slots` for
   * one in the subject, `empty` for a field with nothing in it, and `name` for a signature that is
   * no first name.
   */
  kind: DraftProblem['kind'] | 'no_value' | 'no_slots' | 'empty' | 'name';
  found: string;
}

/**
 * What goes out in no letter, whoever wrote it. The rest of what the check finds is what the model
 * may never write; a founder may, once they have said that it is right.
 */
const NEVER: ReadonlySet<LetterProblem['kind']> = new Set([
  'link',
  'unknown_slot',
  'malformed_slot',
  'joined_slot',
  'hidden_character',
]);

export type CheckedLetter =
  | { ok: false; problems: LetterProblem[] }
  | {
      ok: true;
      /** As it goes out, every slot filled. */
      letter: Letter;
      /** What the founder has to say is right before it can go. */
      doubts: LetterProblem[];
      /** Changes with every word of the letter, with whom it goes to and with its doubts. */
      seen: string;
    };

/** Reads what a founder typed. The subject is never filled: it is mostly the other person's own. */
export function checkLetter(
  typed: Letter,
  { to, facts }: Pick<LetterStart, 'to' | 'facts'>,
  { ourHosts, now }: { ourHosts: readonly string[]; now: Date },
): CheckedLetter {
  const subject = letterLine(typed.subject);
  const text = letterText(typed.text);
  const signature = letterLine(typed.signature);
  const values = letterValues(facts, now);
  const check = { ourHosts };

  const found = checkDraft(text, check).map((problem) => ({ field: 'text' as const, ...problem }));
  const problems: LetterProblem[] = [
    ...(subject ? [] : [{ field: 'subject' as const, kind: 'empty' as const, found: '' }]),
    ...checkDraft(subject, check)
      .filter(({ kind }) => kind === 'link' || kind === 'hidden_character')
      .map((problem) => ({ field: 'subject' as const, ...problem })),
    ...(/\{\{|\}\}/.test(subject)
      ? [{ field: 'subject' as const, kind: 'no_slots' as const, found: '' }]
      : []),
    ...(text ? [] : [{ field: 'text' as const, kind: 'empty' as const, found: '' }]),
    ...found.filter(({ kind }) => NEVER.has(kind)),
    // Known, and with a value for some people: a form date, a streamer's own figures.
    ...slotsIn(text)
      .filter((slot) => !Object.hasOwn(values, slot) && !found.some((p) => p.found.includes(slot)))
      .map((slot) => ({
        field: 'text' as const,
        kind: 'no_value' as const,
        found: `{{${slot}}}`,
      })),
    ...(SIGNATURE.test(signature)
      ? []
      : [{ field: 'signature' as const, kind: 'name' as const, found: signature }]),
  ];
  if (problems.length > 0) return { ok: false, problems };

  const letter = { subject, text: fillSlots(text, values), signature };
  const doubts = found.filter(({ kind }) => !NEVER.has(kind));
  const seen = createHash('sha256')
    .update(JSON.stringify([to, subject, letter.text, signature, doubts]))
    .digest('base64url');
  return { ok: true, letter, doubts, seen };
}
