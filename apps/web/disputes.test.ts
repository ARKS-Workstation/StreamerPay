import type { DisputeDetail, GivenAnswer, ListedDispute } from '@sp/db';
import { copyProblems } from '@sp/ui';
import { describe, expect, it } from 'vitest';

import {
  ANSWERED,
  DISPUTE_STANDING,
  reasonWords,
  type DisputeStanding,
} from './chrome/dispute-copy';
import { disputeRow, disputeView, standingOf } from './lib/disputes';

const NOW = new Date('2027-03-10T12:00:00Z');
const DATES = { locale: 'en-US', timeZone: 'UTC' };
const days = (after: number) => new Date(NOW.getTime() + after * 86_400_000);

const ANSWER: GivenAnswer = {
  ...{ stage: 'dispute', answer: 'evidence', why: 'used', refusal: null },
  ...{ decidedAt: days(-1), sentAt: days(-1) },
};
const DISPUTE: DisputeDetail = {
  ...{ id: '01a2ac09-0ba1-7aca-a2db-92c08a6d6fa3', game: 'Horror Game', second: false },
  ...{ amountCents: 2699n, totalCents: 2699n, takenCents: 2699n, paidAt: days(-30) },
  ...{ status: 'under_review', reason: 'fraudulent', outcome: null },
  ...{ openedAt: days(-1), answerBy: days(6), changedAt: days(-0.5) },
  ...{ feeCents: 1500n, counterFeeCents: 0n, feeReturnedCents: 0n },
  ...{ orderId: '01a2ac09-0c45-71b4-8619-07741b8bc7c5', stripeDisputeId: 'du_1' },
  answer: ANSWER,
  answers: [
    {
      ...ANSWER,
      evidence: {
        ...{ productDescription: 'Horror Game, a video game', serviceDate: 'February 8, 2027' },
        ...{ accessActivityLog: 'All times are UTC.', refundPolicyDisclosure: 'The policy.' },
        uncategorizedText: 'Our receipt',
      },
    },
  ],
};

describe('disputes as the founders see them (plan 6.7, 14.2)', () => {
  it.each([
    ['needs_response', {}, 'answering'],
    ['warning_needs_response', { answer: null }, 'answering'],
    // Ours did not go by itself, for whatever reason.
    ['needs_response', { answer: null, changedAt: days(-1.1) }, 'yours'],
    ['needs_response', { answer: { ...ANSWER, sentAt: null, refusal: 'refused' } }, 'yours'],
    // What Stripe refused was the answer to the bank's question, and now there is another one to give.
    [
      'needs_response',
      { answer: { ...ANSWER, stage: 'inquiry', sentAt: null, refusal: 'refused' } },
      'answering',
    ],
    ['appeal_needs_response', {}, 'yours'],
    // Until a day that is over, or that never was.
    ['needs_response', { answerBy: days(-0.1) }, 'silent'],
    ['needs_response', { answerBy: new Date(0) }, 'silent'],
    ['needs_response', { answerBy: null }, 'answering'],
    ['under_review', {}, 'bank'],
    ['warning_under_review', {}, 'bank'],
    ['appeal_under_review', {}, 'bank'],
    ['something_new', {}, 'bank'],
    ['won', { outcome: 'won' }, 'won'],
    ['lost', { outcome: 'lost' }, 'lost'],
    ['prevented', { outcome: 'lost' }, 'lost'],
    ['prevented', {}, 'settled'],
    ['warning_closed', {}, 'settled'],
  ] as [string, Partial<ListedDispute>, DisputeStanding][])(
    '%s %j: %s',
    (status, more, standing) => {
      expect(standingOf({ ...DISPUTE, status, ...more }, NOW)).toBe(standing);
    },
  );

  it('a row: what, how much, why, and until when a founder can answer one that is theirs', () => {
    expect(disputeRow(DISPUTE, DATES, NOW)).toEqual({
      ...{ id: DISPUTE.id, href: `/console/disputes/${DISPUTE.id}`, standing: 'bank' },
      ...{ opened: 'Mar 9', game: 'Horror Game', amount: '$26.99', until: null },
      ...{ reason: 'They say they did not pay', answer: 'Evidence: the game was used' },
    });
    const yours = { ...DISPUTE, status: 'appeal_needs_response', answer: null };
    expect(disputeRow(yours, DATES, NOW)).toMatchObject({
      ...{ standing: 'yours', until: 'Mar 16', answer: '—' },
    });
  });

  it('its page: the evidence as the bank reads it, and what is for a founder to do', () => {
    const view = disputeView(DISPUTE, DATES, NOW);
    expect(view.yours).toBeNull();
    expect(view.effect).toContain('Until the bank decides, the buyer cannot download');
    expect(view.answers).toMatchObject([
      { stage: 'When the bank took the money', sent: 'Sent on Mar 9, 2027, 12:00 PM.' },
    ]);
    expect(view.answers[0]?.parts.map(({ heading }) => heading)).toEqual([
      'What happened, by the clock',
      'The receipt',
      'The refund policy',
      'What was sold',
      'The day the buyer got it',
    ]);
    const facts = (of: Partial<DisputeDetail>) =>
      Object.fromEntries(
        disputeView({ ...DISPUTE, ...of }, DATES, NOW).facts.map(({ label, value }) => [
          label,
          value,
        ]),
      );
    expect(facts({})).toMatchObject({
      ...{ 'Answer by': 'Mar 16, 2027, 12:00 PM', 'The bank has': '$26.99', 'At Stripe': 'du_1' },
    });
    expect(facts({ answerBy: new Date(0) })['Answer by']).toBe('The bank takes no answer');
    expect(facts({ status: 'won', outcome: 'won' })).toMatchObject({
      Decided: 'Mar 10, 2027, 12:00 AM',
    });

    const refused = { ...ANSWER, sentAt: null, refusal: 'charge_disputed' };
    const theirs = disputeView(
      {
        ...DISPUTE,
        status: 'needs_response',
        answer: refused,
        answers: [{ ...refused, evidence: null }],
      },
      DATES,
      NOW,
    );
    expect(theirs.yours).toBe(
      'Stripe did not take our answer. Answer it in Stripe’s dashboard until Mar 16, 2027, 12:00 PM, or the money is lost.',
    );
    expect(theirs.answers[0]?.sent).toBe('Stripe did not take it (charge_disputed).');
  });

  it('what it costs: the dispute, our answer apart, and what came back', () => {
    const fees = (of: Partial<DisputeDetail>) =>
      disputeView({ ...DISPUTE, ...of }, DATES, NOW).fees;
    expect(fees({ feeCents: 0n })).toEqual([]);
    expect(fees({})).toEqual([{ label: 'For the dispute', amount: '$15.00' }]);
    expect(fees({ feeCents: 3500n, counterFeeCents: 1500n, feeReturnedCents: 1500n })).toEqual([
      { label: 'For the dispute', amount: '$20.00' },
      { label: 'For our answer', amount: '$15.00' },
      { label: 'Given back', amount: '−$15.00' },
    ]);
  });

  it('says what it does to the buyer and to whoever earns on the sale', () => {
    const effect = (of: Partial<DisputeDetail>) =>
      disputeView({ ...DISPUTE, ...of }, DATES, NOW).effect;
    // The bank's word comes first, and the money after it.
    const won = { status: 'won', outcome: 'won' } as const;
    expect(effect(won)).toMatch(
      /^The buyer has the game again\. .* once the bank has sent the money/,
    );
    expect(effect({ ...won, takenCents: 0n })).toBe(
      'The buyer has the game again, and everybody has their share of the sale.',
    );
    expect(effect({ status: 'lost', outcome: 'lost' })).toMatch(/no longer the game/);
    expect(effect({ status: 'warning_under_review' })).toMatch(/^The bank only asks so far/);
    expect(effect({ status: 'warning_closed' })).toMatch(/keeps the game, and the sale stands/);
    expect(effect({ second: true })).toMatch(/^It is about a second payment/);
  });

  it('has words for every answer, and shows a reason that it does not know as Stripe says it', () => {
    expect(reasonWords('product_not_received')).toBe('They say they did not get the game');
    expect(reasonWords('some_new_reason')).toBe('some new reason');
    expect(reasonWords('constructor')).toBe('constructor');
    expect(reasonWords(null)).toBe('Their bank gives no reason');
    const words = [
      ...Object.values(ANSWERED).flatMap(({ short, says }) => [short, says]),
      ...Object.values(DISPUTE_STANDING).map(({ label }) => label),
    ];
    for (const text of words) expect(copyProblems(text), text).toEqual([]);
  });
});
