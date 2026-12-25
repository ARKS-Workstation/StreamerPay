import { terms } from '@sp/config';
import { creatorMail, inviteCode, paidPayout } from '@sp/db';
import { invitePath, inviteTexts, switchIsOn } from '@sp/domain';
import { PayoutPaidEmail, payoutPaidSubject, renderEmail } from '@sp/emails';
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
  render: async (message, { sql, company, origin, now }) => {
    const { payoutId, creatorId } = message;
    if (!payoutId || !creatorId) throw new RenderRefused('it is about no payout');
    const payout = await paidPayout(sql, payoutId);
    if (!payout) return null;
    const mail = await creatorMail(sql, creatorId, now);
    const asks = payout.first && switchIsOn('nudges', mail) && mail.pausedUntil === null;
    const code = asks ? await inviteCode(sql, creatorId, message.createdAt) : null;
    const email = createElement(PayoutPaidEmail, {
      ...{ company, origin, payout },
      dashboardUrl: `${origin}/dashboard`,
      invite: code ? inviteTexts(`${origin}${invitePath(code)}`, terms) : null,
    });
    return { subject: payoutPaidSubject(payout), ...(await renderEmail(email)) };
  },
};
