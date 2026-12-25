import type { CompanyIdentity } from '@sp/config';

import { checkDraft, type DraftCheckOptions, type DraftProblem } from '../draft-check';
import { SIGN_IN_BUTTON, type VariantText } from '../lead-drafts';
import { isLaunchStep } from '../news-drafts';
import { bodySlotsOf, leadSlotOf, ownSlotsOf } from '../nudge-drafts';
import { fillSlots, slotsIn, type SlotValues } from '../slots';
import { NoteEmail } from './note';

/** A variant's body as paragraphs: split at blank lines, trimmed, empty ones dropped. */
export function paragraphsOf(body: string): string[] {
  return body
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

/** A problem with one part of a variant. */
export interface VariantProblem {
  field: 'subject' | 'preheader' | 'body';
  kind: DraftProblem['kind'] | 'paragraphs' | 'one_paragraph' | 'missing_slot';
  found: string;
}

/**
 * Every problem with a variant before a founder can approve it: the draft validator on its
 * subject, preheader and body (plan 11.5), and the shape of its layout (design 10.2): two to five
 * paragraphs in a Note, one in a Launch. Its step says which slots it may have beside those of any
 * message, which its body must have, and which one its first lines. An empty list means it passes.
 */
export function checkVariant(variant: VariantText, options: DraftCheckOptions): VariantProblem[] {
  const problems: VariantProblem[] = [];
  const ownSlots = ownSlotsOf(variant.step);
  for (const field of ['subject', 'preheader', 'body'] as const) {
    for (const problem of checkDraft(variant[field], { ownSlots, ...options })) {
      problems.push({ field, ...problem });
    }
  }
  const lead = leadSlotOf(variant.step);
  const firstLines = `${variant.subject} ${paragraphsOf(variant.body)[0] ?? ''}`;
  if (lead && !slotsIn(firstLines).includes(lead)) {
    problems.push({ field: 'subject', kind: 'missing_slot', found: `{{${lead}}}` });
  }
  for (const slot of bodySlotsOf(variant.step)) {
    if (slotsIn(variant.body).includes(slot)) continue;
    problems.push({ field: 'body', kind: 'missing_slot', found: `{{${slot}}}` });
  }
  const count = paragraphsOf(variant.body).length;
  const found = `${count} paragraphs`;
  if (isLaunchStep(variant.step)) {
    if (count !== 1) problems.push({ field: 'body', kind: 'one_paragraph', found });
  } else if (count < 2 || count > 5) {
    problems.push({ field: 'body', kind: 'paragraphs', found });
  }
  return problems;
}

export interface LeadNoteProps {
  /** The approved variant, and the founder's first name that signs it. */
  variant: VariantText & { signature: string };
  /** Its slots' values: the terms and the lead's form date (plan 11.5). */
  values: SlotValues;
  company: CompanyIdentity;
  origin?: string;
  /** `/join` with the signed lead token (plan 11.2). */
  joinUrl: string;
  unsubscribeUrl: string;
}

/**
 * A lead email, E1-E3 (plan 11.2): a variant filled from the ledger and config and laid out as a
 * Note, with exactly one button, "Sign in with Twitch or YouTube" (design 10.2). Throws if a slot
 * has no value, so nothing half-filled is sent.
 */
export function LeadNote({
  variant,
  values,
  company,
  origin,
  joinUrl,
  unsubscribeUrl,
}: LeadNoteProps) {
  return (
    <NoteEmail
      company={company}
      {...(origin ? { origin } : {})}
      subject={fillSlots(variant.subject, values)}
      preheader={fillSlots(variant.preheader, values)}
      paragraphs={paragraphsOf(fillSlots(variant.body, values))}
      button={{ label: SIGN_IN_BUTTON, href: joinUrl }}
      signature={variant.signature}
      unsubscribeUrl={unsubscribeUrl}
    />
  );
}
