import { notifyMail } from '@sp/db';
import { notifyConfirmUrl, notifyToken, unsubscribeLinks, unsubscribeToken } from '@sp/domain';
import { ConfirmEmail, notifyConfirmation, renderEmail } from '@sp/emails';
import { createElement } from 'react';

import { RenderRefused, type MessageTemplate } from './messages';

/**
 * The email a notify-me sign-up gets (plan 9.5): the double opt-in, or that the address is on the
 * list already. The link's token is made again from the sign-up on every try, so it is stored
 * nowhere but in the email. A confirmation is not commercial mail, but this one leads to some, so
 * it carries an unsubscribe link of its own in its footer.
 */
export const notifyConfirmTemplate: MessageTemplate = {
  kind: 'confirm',
  render: async (message, { sql, company, origin, sealing }) => {
    const signupId = message.notifySignupId;
    const mail = signupId ? await notifyMail(sql, signupId) : null;
    if (!signupId || !mail) throw new RenderRefused('not about a notify-me sign-up');
    let confirmUrl: string | null = null;
    if (!mail.listed) {
      const token = notifyToken(sealing, signupId, mail.confirmTokenHash);
      if (!token) throw new RenderRefused('the key its confirmation link was made with is gone');
      confirmUrl = notifyConfirmUrl(origin, token);
    }
    const props = notifyConfirmation({
      company,
      origin,
      gameTitle: mail.gameTitle,
      email: message.recipient,
      confirmUrl,
      unsubscribeUrl: unsubscribeLinks(origin, unsubscribeToken(sealing, message.recipient)).page,
    });
    return { subject: props.subject, ...(await renderEmail(createElement(ConfirmEmail, props))) };
  },
};
