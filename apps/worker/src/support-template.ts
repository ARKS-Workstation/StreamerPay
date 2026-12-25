import { supportMail } from '@sp/db';
import { checkDraft, renderEmail, SupportEmail } from '@sp/emails';
import { createElement } from 'react';

import { RenderRefused, type MessageTemplate } from './messages';

/**
 * A founder's answer to somebody who wrote to support (plan 14.1): the words they sent, which are
 * kept as they are, so a retry says the same, over what it answers.
 */
export const supportTemplate: MessageTemplate = {
  kind: 'support',
  render: async (message, { sql, company, origin, ourHosts, sealing }) => {
    const about = message.supportMessageId;
    const mail = about ? await supportMail(sql, sealing, about) : null;
    if (!mail) throw new RenderRefused('no founder wrote this answer');
    // It was checked as the founder sent it. A foreign link goes out in no email of ours, whatever
    // let it in.
    const foreign = [mail.subject, mail.text]
      .flatMap((text) => checkDraft(text, { ourHosts }))
      .some(({ kind }) => kind === 'link');
    if (foreign) throw new RenderRefused('the answer has a link that is not ours');
    const email = createElement(SupportEmail, { ...mail, company, origin, ourHosts });
    return { subject: mail.subject, ...(await renderEmail(email)) };
  },
};
