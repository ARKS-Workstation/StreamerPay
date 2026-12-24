import type { AnswerTopic } from '@sp/domain';

/** The topics of the answer bank, in the words the console uses. */
export const TOPIC_LABEL: Readonly<Record<AnswerTopic, string>> = {
  earnings: 'What they earn',
  payouts: 'Getting paid',
  joining: 'Joining',
  games: 'The games',
  code_and_links: 'Codes and links',
  referrals: 'Referrals',
  account: 'Their account',
  company: 'Who we are',
  privacy: 'Their data',
};
