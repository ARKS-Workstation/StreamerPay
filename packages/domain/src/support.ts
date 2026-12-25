import { randomInt } from 'node:crypto';

/**
 * Buyer support (plan 14.1, design 7.3 Contact support): what the form asks, and how an email that
 * comes back finds its conversation again.
 */

/** What the form's first question offers, in its order. */
export const SUPPORT_TOPICS = ['not_working', 'refunds', 'activation', 'other'] as const;
export type SupportTopic = (typeof SUPPORT_TOPICS)[number];

export const SUPPORT_TOPIC_NAMES: Readonly<Record<SupportTopic, string>> = {
  not_working: 'The game doesn’t work',
  refunds: 'Refunds',
  activation: 'Activation and devices',
  other: 'Something else',
};

export const isSupportTopic = (value: unknown): value is SupportTopic =>
  SUPPORT_TOPICS.some((topic) => topic === value);

/** Who wrote a message of a conversation. */
export const SUPPORT_AUTHORS = ['buyer', 'assistant', 'founder'] as const;
export type SupportAuthor = (typeof SUPPORT_AUTHORS)[number];

/** Where a conversation began: on the form, with the assistant, or with an email to us. */
export const SUPPORT_STARTS = ['form', 'assistant', 'email'] as const;
export type SupportStart = (typeof SUPPORT_STARTS)[number];

/** The most of one message on the form: a page and a half of text. */
export const SUPPORT_MESSAGE_MAX = 5_000;

/** No two of these look alike: no I, L, O or U, no 0 or 1. */
const REFERENCE_LETTERS = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const REFERENCE_LENGTH = 6;

/** A conversation's short name, `K7Q2MD`, which stands in the subject of our emails about it. */
export const newSupportReference = (): string =>
  Array.from(
    { length: REFERENCE_LENGTH },
    () => REFERENCE_LETTERS[randomInt(REFERENCE_LETTERS.length)],
  ).join('');

/** The subject of an answer: "Refunds (#K7Q2MD)". */
export const supportSubject = (topic: SupportTopic, reference: string): string =>
  `${SUPPORT_TOPIC_NAMES[topic]} (#${reference})`;

const REFERENCE = new RegExp(
  `(?:^|[^0-9A-Z])#([${REFERENCE_LETTERS}]{${REFERENCE_LENGTH}})(?![0-9A-Z])`,
);

/** The conversation that an email's subject names; null when it names none. */
export const supportReferenceIn = (subject: string): string | null =>
  REFERENCE.exec(subject.toUpperCase())?.[1] ?? null;
