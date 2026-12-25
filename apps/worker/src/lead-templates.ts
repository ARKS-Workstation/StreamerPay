import {
  E3_LAUNCH_STEP,
  E3_PLAYTEST_STEP,
  launchGameOf,
  leadFormDate,
  playtestGameOf,
  REPLY_SIGN_IN_STEP,
  sequenceVariant,
  type QueuedMessage,
} from '@sp/db';
import { joinUrl, leadToken } from '@sp/domain';
import {
  fillSlots,
  LeadNote,
  recipientSlotValues,
  renderEmail,
  termSlotValues,
  type SlotValues,
} from '@sp/emails';
import type postgres from 'postgres';
import { createElement } from 'react';

import { RenderRefused, type MessageTemplate } from './messages';

/**
 * The emails to leads: an approved variant of a step, filled from config and the lead's form date,
 * laid out as a Note whose one button goes to `/join` with the signed lead token. The variant and
 * the date the slots are filled for come from the message row, so a retry says the same; the sealed
 * tokens in its links are fresh on each try, which the send job's handling of a reused idempotency
 * key covers. A variant retired after the message was queued is still the one it sends (it was
 * approved when chosen); only a variant that was never approved is refused.
 */
function leadTemplate(
  name: string,
  kind: 'lead' | 'lead_reply',
  sequenceStep: 1 | 2 | 3 | null,
  /** What fills the slots that only this email has. */
  own: (
    message: QueuedMessage,
    sql: postgres.TransactionSql,
  ) => Promise<SlotValues> = async () => ({}),
): MessageTemplate {
  return {
    kind,
    render: async (message, context) => {
      const { leadId, variantId } = message;
      if (message.sequenceStep !== sequenceStep || !leadId || !variantId) {
        throw new RenderRefused(`not an ${name} email with a lead and a variant`);
      }
      if (!context.unsubscribeUrl)
        throw new RenderRefused('a lead email needs its unsubscribe link');
      const variant = await sequenceVariant(context.sql, variantId);
      if (
        !variant ||
        variant.step !== name ||
        variant.status === 'draft' ||
        variant.preheader === null ||
        variant.signature === null
      ) {
        throw new RenderRefused(`variant ${variantId} was never an approved ${name} variant`);
      }
      const formDate = await leadFormDate(context.sql, leadId);
      const values = {
        ...(await own(message, context.sql)),
        ...termSlotValues(),
        ...recipientSlotValues({
          formDate: formDate ? new Date(`${formDate}T00:00:00Z`) : null,
          now: message.createdAt,
        }),
      };
      const token = leadToken(context.sealing, { leadId, messageId: message.id });
      const { html, text } = await renderEmail(
        createElement(LeadNote, {
          variant: {
            step: name,
            subject: variant.subject,
            preheader: variant.preheader,
            body: variant.body,
            signature: variant.signature,
          },
          values,
          company: context.company,
          origin: context.origin,
          joinUrl: joinUrl(context.origin, token),
          unsubscribeUrl: context.unsubscribeUrl,
        }),
      );
      return { subject: fillSlots(variant.subject, values), html, text };
    },
  };
}

/** E1 and E2 (plan 11.2), with the variant the sequence job chose. */
export const sequenceTemplate = (step: 1 | 2): MessageTemplate =>
  leadTemplate(`e${step}`, 'lead', step);

/** An E3 about news of one kind; the game is the one that the sequence job noted with it. */
const e3Template = (
  step: string,
  gameOf: (sql: postgres.TransactionSql, messageId: string) => Promise<string | null>,
): MessageTemplate =>
  leadTemplate(step, 'lead', 3, async (message, sql) => {
    const game = await gameOf(sql, message.id);
    if (!game) throw new RenderRefused(`an ${step} that is about no game`);
    return { game };
  });
const launchE3 = e3Template(E3_LAUNCH_STEP, launchGameOf);
const playtestE3 = e3Template(E3_PLAYTEST_STEP, playtestGameOf);

/** E3 (plan 11.2): about a launch, or about a playtest. */
export const e3NewsTemplate: MessageTemplate = {
  kind: 'lead',
  render: async (message, context) =>
    ((await launchGameOf(context.sql, message.id)) ? launchE3 : playtestE3).render(
      message,
      context,
    ),
};

/** The answer to a lead who writes that they want in (plan 11.3 step 5). */
export const signInReplyTemplate = leadTemplate(REPLY_SIGN_IN_STEP, 'lead_reply', null);
