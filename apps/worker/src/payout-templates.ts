import { terms } from '@sp/config';
import { creatorMail, inviteCode, paidPayout, payoutAccount, payoutDetailsLinkState } from '@sp/db';
import { invitePath, inviteTexts, payoutDetailsLink, switchIsOn } from '@sp/domain';
import {
  ConfirmEmail,
  payoutDetailsConfirmation,
  PayoutPaidEmail,
  payoutPaidSubject,
  renderEmail,
} from '@sp/emails';
import { createElement } from 'react';

import { RenderRefused, type MessageTemplate } from './messages';

/**
 * "Paid $X" (plan 7.2 step 5, 12.7): what the bank took to the streamer, and what it was made of. A
 * payout that came back before the email went is told of by the notice about that alone.
 *
 * The first one that arrives is a moment to ask them to invite somebody (T49), unless they want no tips
 * from us (Creator Terms 26.3) or have paused them. The later ones only say what was paid.
 */
export const payoutPaidTemplate: MessageTemplate = {
  kind: 'payout_notice',
  render: async (message, { sql, company, origin, sealing, now }) => {
    const { payoutId, creatorId } = message;
    if (!payoutId || !creatorId) throw new RenderRefused('it is about no payout');
    const [payout, ending] = await Promise.all([
      paidPayout(sql, payoutId),
      payoutAccount(sql, sealing, payoutId),
    ]);
    if (!payout || ending === null) return null;
    const mail = await creatorMail(sql, creatorId, now);
    const asks = payout.first && switchIsOn('nudges', mail) && mail.pausedUntil === null;
    const code = asks ? await inviteCode(sql, creatorId, message.createdAt) : null;
    const email = createElement(PayoutPaidEmail, {
      ...{ company, origin, payout, ending },
      dashboardUrl: `${origin}/dashboard`,
      invite: code ? inviteTexts(`${origin}${invitePath(code)}`, terms) : null,
    });
    return { subject: payoutPaidSubject(payout), ...(await renderEmail(email)) };
  },
};

/**
 * The link that makes new bank details count (plan 7.4, Creator Terms 16.6 (b), 16.9). It names this
 * message, and the details wait under its ID. If other ones were given since, there is nothing left to
 * confirm.
 */
export const payoutDetailsTemplate: MessageTemplate = {
  kind: 'confirm',
  render: async (message, { sql, company, origin, sealing, now }) => {
    const { id: messageId, creatorId, recipient: email } = message;
    if (!creatorId) throw new RenderRefused('it is about no creator');
    const link = await payoutDetailsLinkState(sql, sealing, { messageId, creatorId, now });
    if (link?.state !== 'waiting' || !link.details) return null;
    const props = payoutDetailsConfirmation({
      ...{ company, origin, email, ending: link.details.ending },
      ...{ first: link.first, sameAccount: link.sameAccount },
      confirmUrl: payoutDetailsLink.url(origin, payoutDetailsLink.token(sealing, messageId)),
    });
    return { subject: props.subject, ...(await renderEmail(createElement(ConfirmEmail, props))) };
  },
};
