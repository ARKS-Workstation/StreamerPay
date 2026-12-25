import type { AnswerTopic, ReplyTopic } from '@sp/domain';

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

/** What somebody writes to us about, with the topics that the answer bank leaves to a founder. */
const REPLY_TOPIC_LABEL: Readonly<Record<ReplyTopic, string>> = {
  ...TOPIC_LABEL,
  money_dispute: 'Money in dispute',
  legal: 'A legal matter',
  press: 'The press',
};

/** A topic by its label; one that an earlier version stored is shown by its own name. */
export const topicName = (topic: string): string => {
  const labels: Readonly<Record<string, string>> = REPLY_TOPIC_LABEL;
  return Object.hasOwn(labels, topic) ? (labels[topic] ?? topic) : topic;
};
