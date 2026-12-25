import {
  ANSWER_TEMPLATE_ID,
  BANK_DETAILS_TEMPLATE_ID,
  EMAIL_CHANGE_TEMPLATE_ID,
  FIRST_SALE_CLEARED_TEMPLATE_ID,
  LAUNCH_TEMPLATE_ID,
  LINK_FIX_TEMPLATE_ID,
  NO_SALE_TEMPLATE_ID,
  NEWS_TEMPLATE_ID,
  NOTICE_TEMPLATE_ID,
  NOTIFY_CONFIRM_TEMPLATE_ID,
  PAYOUT_DETAILS_TEMPLATE_ID,
  PAYOUT_PAID_TEMPLATE_ID,
  RECAP_TEMPLATE_ID,
  RECEIPT_TEMPLATE,
  REFUND_DECLINED_TEMPLATE,
  REFUND_FAILED_TEMPLATE,
  REFUND_TEMPLATE,
  REPLY_SIGN_IN_TEMPLATE_ID,
  SEQUENCE_TEMPLATE_IDS,
  SIGN_IN_CODE_TEMPLATE_ID,
  STALL_TEMPLATE_ID,
  SUPPORT_TEMPLATE_ID,
} from '@sp/db';
import { STORED_MESSAGE_KIND } from '@sp/domain';

import {
  emailChangeTemplate,
  newsTemplate,
  noticeTemplate,
  signInTemplates,
} from './account-templates';
import { answerTemplate } from './answer-template';
import { launchTemplate } from './launch-mail';
import { e3NewsTemplate, sequenceTemplate, signInReplyTemplate } from './lead-templates';
import { linkFixTemplate } from './link-fix';
import type { MessageTemplates } from './messages';
import { bankDetailsTemplate, firstSaleClearedTemplate } from './money-notices';
import { notifyConfirmTemplate } from './notify-templates';
import { noSaleTemplate, stallTemplate } from './nudge-triggers';
import {
  receiptTemplate,
  refundDeclinedTemplate,
  refundFailedTemplate,
  refundTemplate,
  type OrderMailSettings,
} from './order-templates';
import { payoutDetailsTemplate, payoutPaidTemplate } from './payout-templates';
import { playtestTemplates } from './playtest-mail';
import { recapTemplate } from './recaps';
import { signInCodeTemplate } from './sign-in-templates';
import { supportTemplate } from './support-template';

/**
 * The templates the send job renders, by `messages.template_id` (plan 4.1). Each message joins
 * with the task that sends it: E1 and E2 with the sequence (M1a.18), the sign-in reply with the
 * reply job (M1b.6), a founder's answers with the answer bank (M1b.7), notices about our terms and
 * a creator's account, and the link to a new address of theirs, with the message gate (M1b.32), the
 * notify-me confirmation with its lists (M1a.31), the email about a missing link with its re-check
 * (M1b.34), the other nudges with their triggers (M4.8, M4.9), the sign-in code with signing in by
 * email (M2.1), "Paid $X" with the payout batches (M2b.8), an answer to a buyer with the support
 * inbox (M2.28), the first sale that cleared and the bank details we need (M2.23), the link to bank
 * details with their form (M2b.4), E3 and what creators hear of a playtest with telling people of one
 * (M3a.25), the launch email with putting a game on sale (LG.4), what everybody with an account hears
 * of a new Privacy Policy or a game that moves (M2.42), the recaps (M4.7). A queued message whose
 * template is not here is cancelled as refused, and the founders are alerted.
 */
export const MESSAGE_TEMPLATES: MessageTemplates = {
  [SEQUENCE_TEMPLATE_IDS[1]]: sequenceTemplate(1),
  [SEQUENCE_TEMPLATE_IDS[2]]: sequenceTemplate(2),
  [SEQUENCE_TEMPLATE_IDS[3]]: e3NewsTemplate,
  [NOTIFY_CONFIRM_TEMPLATE_ID]: notifyConfirmTemplate,
  [REPLY_SIGN_IN_TEMPLATE_ID]: signInReplyTemplate,
  [ANSWER_TEMPLATE_ID]: answerTemplate,
  [NOTICE_TEMPLATE_ID]: noticeTemplate,
  [NEWS_TEMPLATE_ID]: newsTemplate,
  [EMAIL_CHANGE_TEMPLATE_ID]: emailChangeTemplate,
  [LINK_FIX_TEMPLATE_ID]: linkFixTemplate,
  [STALL_TEMPLATE_ID]: stallTemplate,
  [NO_SALE_TEMPLATE_ID]: noSaleTemplate,
  [SIGN_IN_CODE_TEMPLATE_ID]: signInCodeTemplate,
  [PAYOUT_PAID_TEMPLATE_ID]: payoutPaidTemplate,
  [SUPPORT_TEMPLATE_ID]: supportTemplate,
  [FIRST_SALE_CLEARED_TEMPLATE_ID]: firstSaleClearedTemplate,
  [BANK_DETAILS_TEMPLATE_ID]: bankDetailsTemplate,
  [RECAP_TEMPLATE_ID]: recapTemplate,
  [PAYOUT_DETAILS_TEMPLATE_ID]: payoutDetailsTemplate,
  ...signInTemplates,
};

/** All of them: the ones above, and those that also need a setting of the worker's. */
export const messageTemplates = (orders: OrderMailSettings): MessageTemplates => ({
  ...MESSAGE_TEMPLATES,
  ...playtestTemplates(orders.assetsOrigin),
  [LAUNCH_TEMPLATE_ID]: launchTemplate(orders.assetsOrigin),
  [RECEIPT_TEMPLATE]: receiptTemplate(orders),
  [REFUND_TEMPLATE]: refundTemplate(orders),
  [REFUND_FAILED_TEMPLATE]: refundFailedTemplate(orders),
  [REFUND_DECLINED_TEMPLATE]: refundDeclinedTemplate(orders),
});

/**
 * Checks a template set at start-up: every ID in the form `messages.template_id` allows, and every
 * kind one that is queued as a message (founder alerts are not). Throws naming the first problem.
 */
export function checkTemplates(templates: MessageTemplates): void {
  for (const [id, template] of Object.entries(templates)) {
    if (!/^[a-z0-9_.-]+$/.test(id)) throw new Error(`template ID ${id} is not lowercase a-z0-9_.-`);
    if (!STORED_MESSAGE_KIND[template.kind]) {
      throw new Error(`template ${id} renders ${template.kind}, which is never queued`);
    }
  }
}
