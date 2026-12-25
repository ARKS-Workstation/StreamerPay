import { newsMail, noticeMail } from '@sp/db';
import { emailChangeToken, emailChangeUrl, NOTICES_PATH } from '@sp/domain';
import { ConfirmEmail, newAddressConfirmation, NoticeEmail, renderEmail } from '@sp/emails';
import { createElement } from 'react';

import { RenderRefused, type MessageTemplate } from './messages';

/**
 * A notice about our terms or a creator's account (Creator Terms 34.6): the words that stand on
 * their dashboard, which were fixed as the notice was written, so a retry says the same.
 */
export const noticeTemplate: MessageTemplate = {
  kind: 'account_notice',
  render: async (message, { sql, company, origin, ourHosts }) => {
    const notice = await noticeMail(sql, message.id);
    if (!notice) throw new RenderRefused('it carries no notice');
    const dashboardUrl = `${origin}${NOTICES_PATH}`;
    const email = createElement(NoticeEmail, {
      ...notice,
      company,
      origin,
      dashboardUrl,
      ourHosts,
    });
    return { subject: notice.subject, ...(await renderEmail(email)) };
  },
};

/** What everybody with an account hears, for whoever is no creator (`account-news.ts` in @sp/db). */
export const newsTemplate: MessageTemplate = {
  kind: 'account_notice',
  render: async (message, { sql, company, origin, ourHosts }) => {
    const news = message.newsId ? await newsMail(sql, message.newsId) : null;
    if (!news) throw new RenderRefused('it carries no news');
    const props = { ...news, company, origin, ourHosts, dashboardUrl: null };
    const email = createElement(NoticeEmail, props);
    return { subject: news.subject, ...(await renderEmail(email)) };
  },
};

/**
 * The link to a creator's new address (Creator Terms 26.6). The link names this message, whose
 * record has the address and who asked, so nothing more is stored.
 */
export const emailChangeTemplate: MessageTemplate = {
  kind: 'confirm',
  render: async (message, { company, origin, sealing }) => {
    const props = newAddressConfirmation({
      company,
      origin,
      email: message.recipient,
      confirmUrl: emailChangeUrl(origin, emailChangeToken(sealing, message.id)),
    });
    return { subject: props.subject, ...(await renderEmail(createElement(ConfirmEmail, props))) };
  },
};
