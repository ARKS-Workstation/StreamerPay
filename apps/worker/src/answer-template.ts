import { answerAskedAt, answerMail } from '@sp/db';
import { unsubscribeLinks, unsubscribeToken } from '@sp/domain';
import { AnswerEmail, checkDraft, renderEmail } from '@sp/emails';
import { createElement } from 'react';

import { RenderRefused, type MessageTemplate } from './messages';

/**
 * A founder's answer to someone who wrote to us (plan 11.3, P22): the words they sent, which are
 * kept with every slot filled, so a retry says the same. It may go out after an unsubscribe that is
 * older than the question (`askedAt`), and carries an unsubscribe link of its own in its footer,
 * though it is no commercial mail.
 */
export const answerTemplate: MessageTemplate = {
  kind: 'answer',
  askedAt: ({ id }, sql) => answerAskedAt(sql, id),
  render: async (message, { sql, company, origin, ourHosts, sealing }) => {
    const letter = await answerMail(sql, sealing, message.id);
    if (!letter) throw new RenderRefused('no founder wrote this answer');
    // It was checked as the founder sent it. A foreign link goes out in no email of ours, whatever
    // let it in.
    const problems = [letter.subject, letter.text].flatMap((text) =>
      checkDraft(text, { ourHosts }),
    );
    if (problems.some(({ kind }) => kind === 'link')) {
      throw new RenderRefused('the answer has a link that is not ours');
    }
    const email = createElement(AnswerEmail, {
      ...letter,
      company,
      origin,
      ourHosts,
      unsubscribeUrl: unsubscribeLinks(origin, unsubscribeToken(sealing, message.recipient)).page,
    });
    return { subject: letter.subject, ...(await renderEmail(email)) };
  },
};
