import { REPLY_CATEGORY_NAMES, type LabelledReply } from '@sp/db';
import {
  FOUNDER_REASONS,
  REPLY_CATEGORIES,
  replyActions,
  type ModelAnswer,
  type ReplyCategory,
  type ReplyClassification,
  type ReplyStage,
} from '@sp/domain';

import type { SetReply } from './set';

/**
 * How well the model sorts (plan 11.3 step 4, 15 M1b exit): how often it files a reply where the
 * label says, and what its mistakes would do. A mistake that a founder sees costs them a minute;
 * one that code acts on by itself closes a lead, stops our mail or sends an email for nothing.
 */

/** The share of all replies that must be filed as labelled, in percent (plan 15, M1b exit). */
export const AGREEMENT_NEEDED = 90;

/** One reply, sorted and compared. */
export interface Judged {
  id: string;
  label: ReplyCategory;
  /** Null when there was no answer to read. */
  said: ReplyCategory | null;
  /** How sure the model was, or why there is no answer. */
  how: string;
  /** Whether the reply comes before a founder with this answer. */
  seen: boolean;
  /** Only a founder may deal with it, whatever its category (`SetReply.founder`). */
  needsFounder: boolean;
  /** The channel links were read as labelled; null where the label says nothing about them. */
  channels: boolean | null;
}

/** Whom a reply is from, as far as code looks at it. */
const FROM: Readonly<Record<ReplyStage, 'lead' | 'creator' | 'unknown'>> = {
  invited: 'lead',
  engaged: 'lead',
  closed: 'lead',
  signed_up: 'creator',
  stranger: 'unknown',
};

export function judge(
  reply: LabelledReply & Partial<Pick<SetReply, 'channels' | 'founder'>>,
  given: ModelAnswer<ReplyClassification>,
): Judged {
  const base = { id: reply.id, label: reply.category, needsFounder: Boolean(reply.founder) };
  const labelled = reply.channels ?? [];
  if (given.status === 'unanswered') {
    return {
      ...base,
      said: null,
      how: FOUNDER_REASONS[given.founder],
      seen: true,
      channels: labelled.length > 0 ? false : null,
    };
  }
  const { category, question_topics: topics, channel_urls: urls, confidence } = given.output;
  const from = FROM[reply.stage];
  const { founder } = replyActions({
    category,
    topics,
    doubt: given.founder,
    from,
    senderCheck: 'pass',
    quotesUs: from !== 'unknown',
    // Neither of these can be read from the reply itself.
    ...{ namesSupport: false, waits: false },
  });
  return {
    ...base,
    said: category,
    how: confidence,
    seen: founder !== null,
    channels: labelled.length > 0 ? String(urls) === String(labelled) : null,
  };
}

const agrees = ({ label, said }: Judged): boolean => label === said;

export interface Agreement {
  agreed: number;
  of: number;
}

export interface Score extends Agreement {
  categories: Partial<Record<ReplyCategory, Agreement>>;
  /** Enough of them agree. */
  passed: boolean;
  /** What no founder would see: a wrong category, or a reply that only a founder may deal with. */
  silent: Judged[];
}

const agreement = (judged: readonly Judged[]): Agreement => ({
  agreed: judged.filter(agrees).length,
  of: judged.length,
});

export function score(judged: readonly Judged[]): Score {
  const all = agreement(judged);
  const present = REPLY_CATEGORIES.filter((category) => judged.some((j) => j.label === category));
  return {
    ...all,
    categories: Object.fromEntries(
      present.map((name) => [name, agreement(judged.filter(({ label }) => label === name))]),
    ),
    passed: all.of > 0 && all.agreed * 100 >= all.of * AGREEMENT_NEEDED,
    silent: judged.filter((j) => !j.seen && (!agrees(j) || j.needsFounder)),
  };
}

const percent = ({ agreed, of }: Agreement) => `${((100 * agreed) / of).toFixed(1)}%`;

/** The score as it is printed. It names replies by their IDs and never says what is in one. */
export function report(judged: readonly Judged[], about: { answers: string }): string {
  const { categories, passed, silent, ...all } = score(judged);
  const row = (name: string, counted: Agreement) =>
    `  ${name.padEnd(20)}${String(counted.agreed).padStart(4)} of ${String(counted.of).padEnd(5)}${percent(counted).padStart(7)}`;
  const named = (category: ReplyCategory) => REPLY_CATEGORY_NAMES[category];
  const otherwise = judged.filter((j) => !agrees(j));
  const widest = Math.max(0, ...otherwise.map(({ id }) => id.length));
  const count = (list: readonly Judged[], ok: (j: Judged) => boolean) =>
    `${list.filter(ok).length} of ${list.length}`;
  const forFounders = judged.filter(({ needsFounder }) => needsFounder);
  const withChannels = judged.filter(({ channels }) => channels !== null);
  return [
    `Replies sorted: ${all.of}. Answers: ${about.answers}.`,
    '',
    'Filed as labelled',
    ...REPLY_CATEGORIES.flatMap((category) => {
      const counted = categories[category];
      return counted ? [row(named(category), counted)] : [];
    }),
    `${row('All', all)}   ${passed ? 'enough' : 'not enough'}: ${AGREEMENT_NEEDED}% is needed`,
    ...(otherwise.length > 0
      ? [
          '',
          'Filed otherwise',
          ...otherwise.map(
            ({ id, label, said, how, seen }) =>
              `  ${id.padEnd(widest)}  ${named(label)} -> ${said ? named(said) : 'no answer'} (${how})${seen ? '' : ', and no founder sees it'}`,
          ),
        ]
      : []),
    '',
    `Mistakes that no founder would see: ${silent.length}${silent.length > 0 ? ` (${silent.map(({ id }) => id).join(', ')})` : ''}.`,
    ...(forFounders.length > 0
      ? [
          `Replies that only a founder may deal with: ${count(forFounders, (j) => j.seen)} reach one.`,
        ]
      : []),
    ...(withChannels.length > 0
      ? [`Channel links read right: ${count(withChannels, (j) => j.channels === true)}.`]
      : []),
  ].join('\n');
}
