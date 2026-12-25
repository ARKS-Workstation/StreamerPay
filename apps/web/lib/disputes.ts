import { DISPUTE_LATE_AFTER_HOURS, type DisputeDetail, type ListedDispute } from '@sp/db';
import type { DisputeStage } from '@sp/domain';
import { formatDate, formatMoney, type DateContext } from '@sp/ui/format';

import {
  ANSWERED,
  effectWords,
  reasonWords,
  sentWords,
  STAGE,
  type DisputeStanding,
} from '../chrome/dispute-copy';
import { consoleMoment } from './leads';

/** Disputes as the console shows them (plan 6.7, 14.2), ready for the browser. */

export const DISPUTES_PATH = '/console/disputes';

const HOUR = 3_600_000;

/** How a dispute stands at `now`. */
export function standingOf(dispute: ListedDispute, now: Date): DisputeStanding {
  const { status, outcome, answer, openedAt, answerBy, changedAt } = dispute;
  if (outcome) return outcome;
  if (status === 'warning_closed' || status === 'prevented') return 'settled';
  // A second round, which the worker leaves to the founders.
  if (status === 'appeal_needs_response') return 'yours';
  if (status !== 'needs_response' && status !== 'warning_needs_response') return 'bank';
  if (answerBy && (answerBy <= openedAt || answerBy <= now)) return 'silent';
  const stage: DisputeStage = status === 'needs_response' ? 'dispute' : 'inquiry';
  const late = now.getTime() - changedAt.getTime() > DISPUTE_LATE_AFTER_HOURS * HOUR;
  return late || (answer?.stage === stage && answer.refusal !== null) ? 'yours' : 'answering';
}

export interface DisputeRow {
  id: string;
  href: string;
  opened: string;
  game: string;
  amount: string;
  reason: string;
  standing: DisputeStanding;
  /** What we answered, in a few words; a dash while there is nothing. */
  answer: string;
  /** Until when a founder can answer, for one that waits for them. */
  until: string | null;
}

export function disputeRow(dispute: ListedDispute, dates: DateContext, now: Date): DisputeRow {
  const { id, game, amountCents, reason, openedAt, answerBy, answer } = dispute;
  const standing = standingOf(dispute, now);
  return {
    ...{ id, game, standing, href: `${DISPUTES_PATH}/${id}` },
    opened: formatDate(openedAt, { ...dates, now }),
    amount: formatMoney(amountCents),
    reason: reasonWords(reason),
    answer: answer ? ANSWERED[answer.why].short : '—',
    until: standing === 'yours' && answerBy ? formatDate(answerBy, { ...dates, now }) : null,
  };
}

/** The parts of our evidence, by what a bank looks for in each. */
const PARTS = [
  ['accessActivityLog', 'What happened, by the clock'],
  ['uncategorizedText', 'The receipt'],
  ['refundPolicyDisclosure', 'The refund policy'],
  ['productDescription', 'What was sold'],
  ['serviceDate', 'The day the buyer got it'],
] as const;

export interface DisputeView {
  amount: string;
  standing: DisputeStanding;
  /** What to do, for one that waits for a founder. */
  yours: string | null;
  effect: string;
  facts: { label: string; value: string; code?: boolean }[];
  answers: {
    id: string;
    stage: string;
    says: string;
    sent: string;
    parts: { heading: string; text: string }[];
  }[];
  /** What Stripe took, and gave back; empty while it took nothing. */
  fees: { label: string; amount: string }[];
}

export function disputeView(dispute: DisputeDetail, dates: DateContext, now: Date): DisputeView {
  const { status, answerBy, openedAt, changedAt, answers, stripeDisputeId } = dispute;
  const { feeCents, counterFeeCents, feeReturnedCents, takenCents, amountCents } = dispute;
  const standing = standingOf(dispute, now);
  const moment = consoleMoment(dates);
  const refusal = answers.find((answer) => answer.refusal !== null);
  const why =
    status === 'appeal_needs_response'
      ? 'The bank asks a second time.'
      : refusal
        ? 'Stripe did not take our answer.'
        : 'Our answer did not go by itself.';
  const last = answerBy ? ` until ${moment(answerBy)}` : '';
  const open = answerBy !== null && answerBy > openedAt;
  return {
    amount: formatMoney(amountCents),
    standing,
    yours:
      standing === 'yours'
        ? `${why} Answer it in Stripe’s dashboard${last}, or the money is lost.`
        : null,
    effect: effectWords(standing, dispute),
    facts: [
      { label: 'Game', value: dispute.game },
      { label: 'Order', value: dispute.orderId, code: true },
      { label: 'Paid', value: `${formatMoney(dispute.totalCents)} on ${moment(dispute.paidAt)}` },
      { label: 'Why', value: reasonWords(dispute.reason) },
      { label: 'Opened', value: moment(openedAt) },
      ...(['won', 'lost', 'settled'].includes(standing)
        ? [{ label: 'Decided', value: moment(changedAt) }]
        : [
            {
              label: 'Answer by',
              value: open && answerBy ? moment(answerBy) : 'The bank takes no answer',
            },
          ]),
      { label: 'The bank has', value: formatMoney(takenCents) },
      { label: 'At Stripe', value: stripeDisputeId, code: true },
    ],
    answers: answers.map((answer) => ({
      id: answer.stage,
      stage: STAGE[answer.stage],
      says: ANSWERED[answer.why].says,
      sent: sentWords(answer, moment),
      parts: PARTS.flatMap(([part, heading]) => {
        const text = answer.evidence?.[part];
        return text ? [{ heading, text }] : [];
      }),
    })),
    fees: [
      ...(feeCents > counterFeeCents
        ? [{ label: 'For the dispute', amount: formatMoney(feeCents - counterFeeCents) }]
        : []),
      ...(counterFeeCents > 0n
        ? [{ label: 'For our answer', amount: formatMoney(counterFeeCents) }]
        : []),
      ...(feeReturnedCents > 0n
        ? [{ label: 'Given back', amount: formatMoney(-feeReturnedCents) }]
        : []),
    ],
  };
}
