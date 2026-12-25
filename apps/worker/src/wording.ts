import { approvedSequenceVariants, sequenceVariant, type SequenceVariant } from '@sp/db';
import { ownSlotsOf, slotsIn, termSlotValues } from '@sp/emails';
import type postgres from 'postgres';

import { RenderRefused } from './messages';
import { leastUsed } from './sequence';

/**
 * The wording of a nudge (plan 11.6): one that a founder has approved, chosen as the nudge is
 * offered, and read again as it goes out.
 */

/**
 * The approved wording of a step that is sent next, the least used one first; null while there is
 * none. One with a slot that the emails of this step could not fill is passed over.
 */
export async function nextWording(
  tx: postgres.TransactionSql,
  step: string,
): Promise<SequenceVariant | null> {
  const filled = [...Object.keys(termSlotValues()), ...ownSlotsOf(step)];
  const approved = await approvedSequenceVariants(tx, [step]);
  return leastUsed(
    approved.filter(({ subject, preheader, body }) =>
      slotsIn(`${subject} ${preheader} ${body}`).every((slot) => filled.includes(slot)),
    ),
  );
}

/** A wording as it goes out: signed by the founder who approved it. */
export interface SignedWording {
  step: string;
  subject: string;
  preheader: string;
  body: string;
  signature: string;
}

/**
 * The wording that was chosen for an email, which a founder may have retired since. Refuses one that
 * was never approved, or was written for none of these steps.
 */
export async function chosenWording(
  sql: postgres.TransactionSql,
  variantId: string,
  ...steps: readonly string[]
): Promise<SignedWording> {
  const wording = await sequenceVariant(sql, variantId);
  if (
    !wording ||
    !steps.includes(wording.step) ||
    wording.status === 'draft' ||
    wording.preheader === null ||
    wording.signature === null
  ) {
    throw new RenderRefused(`variant ${variantId} was never approved for ${steps.join(' or ')}`);
  }
  const { step, subject, preheader, body, signature } = wording;
  return { step, subject, preheader, body, signature };
}
