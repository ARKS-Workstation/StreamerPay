import { describe, expect, it } from 'vitest';

import { disputeAnswer, disputeEvidence, stageOf, type DisputeRecords } from './index';

const at = (time: string) => new Date(`2027-03-${time}:00Z`);

/** A sale of the horror game at its launch price with a code, played for two evenings. */
const RECORDS: DisputeRecords = {
  orderId: '01a2ac09-0ba1-7aca-a2db-92c08a6d6fa3',
  game: 'Horror Game',
  paidAt: at('04T20:00'),
  listPriceCents: 2999n,
  discountCents: 300n,
  taxCents: 270n,
  totalCents: 2969n,
  second: false,
  receiptAt: at('04T20:01'),
  agreed: {
    ...{ buyerTerms: '1.0', refundPolicy: '1.1' },
    ...{ refundWindowDays: 14, refundMaxPlayMinutes: 120 },
  },
  consentedAt: null,
  ipCountry: null,
  taxCountry: 'US',
  downloads: [{ at: at('04T20:03'), version: '1.0.0', platform: 'windows' }],
  activations: [{ at: at('04T20:21'), platform: 'windows' }],
  sessions: [
    { at: at('05T18:02'), minutes: 125, version: '1.0.1', platform: 'windows' },
    { at: at('04T20:22'), minutes: 60, version: '1.0.0', platform: 'windows' },
  ],
  playedMinutes: 185,
  refunds: [],
};

describe('what we answer when a buyer disputes a payment (plan 6.7, P36 part 2)', () => {
  it('only while the bank waits for an answer', () => {
    expect(stageOf('needs_response')).toBe('dispute');
    expect(stageOf('warning_needs_response')).toBe('inquiry');
    for (const status of [
      ...['under_review', 'won', 'lost', 'prevented', 'warning_under_review', 'warning_closed'],
      // A second round is for a founder.
      ...['appeal_needs_response', 'appeal_under_review', 'something_new', 'constructor'],
    ]) {
      expect(stageOf(status), status).toBeNull();
    }
  });

  it.each([
    // What P36 says: the records decide.
    ['dispute', false, false, true, 'evidence', 'used'],
    ['dispute', false, false, false, 'accept', 'unused'],
    // The buyer has the money already, so the bank would take it twice, whatever was played.
    ['dispute', true, false, false, 'evidence', 'refunded'],
    ['dispute', true, true, true, 'evidence', 'refunded'],
    // It is theirs, and this is how it gets to them.
    ['dispute', false, true, true, 'accept', 'owed'],
    ['dispute', false, true, false, 'accept', 'owed'],
    // A bank that only asks gets an answer.
    ['inquiry', false, false, true, 'evidence', 'used'],
    ['inquiry', false, false, false, 'evidence', 'asked'],
    ['inquiry', true, false, false, 'evidence', 'refunded'],
  ] as const)(
    '%s, refunded %s, owed %s, used %s: %s, since it is %s',
    (stage, refunded, owed, used, answer, why) => {
      expect(disputeAnswer({ stage, refunded, owed, used })).toEqual({ answer, why });
    },
  );

  it('says nothing to a bank that asks while our own refund is on its way', () => {
    for (const used of [true, false]) {
      expect(disputeAnswer({ stage: 'inquiry', refunded: false, owed: true, used })).toBeNull();
    }
  });
});

describe('the evidence a bank reads (Refund Policy 14.4, Privacy Policy 8.4)', () => {
  it('lists by the clock what was bought, downloaded, activated and played', () => {
    const evidence = disputeEvidence(RECORDS);
    expect(evidence.productDescription).toBe(
      'Horror Game, a video game for computers. It is sold as a download, with a license for the buyer’s account that has no end date. Nothing is shipped.',
    );
    expect(evidence.serviceDate).toBe('March 4, 2027');
    expect(evidence.accessActivityLog.split('\n')).toEqual([
      'All times are UTC.',
      '2027-03-04 20:00  Paid. The game was in the buyer’s library at once.',
      '2027-03-04 20:03  Downloaded version 1.0.0 for Windows.',
      '2027-03-04 20:21  Activated on a computer with Windows, by somebody who was signed in to the buyer’s account.',
      '2027-03-04 20:22  Played for 1 hour (version 1.0.0, Windows).',
      '2027-03-05 18:02  Played for 2 hours and 5 minutes (version 1.0.1, Windows).',
      'Played for 3 hours and 5 minutes in all.',
    ]);
    expect(evidence.uncategorizedText.split('\n')).toEqual([
      'Our receipt, sent to the buyer by email on 2027-03-04 20:01 UTC:',
      'Order 01a2ac09-0ba1-7aca-a2db-92c08a6d6fa3, paid on 2027-03-04 20:00 UTC',
      'Horror Game: $29.99',
      'Discount: -$3.00',
      'Sales tax: $2.70',
      'Paid: $29.69',
      '',
      'Country of the billing address: United States',
    ]);
    expect(evidence.refundPolicyDisclosure.split('\n')).toEqual([
      'Before paying, the buyer agreed to our Buyer Terms (version 1.0) and our Refund Policy (version 1.1), which the checkout page links to.',
      'The policy gives the money back within 14 days of the purchase if the game was played for less than 2 hours. Refunds are asked for in the buyer’s library on our site.',
    ]);
  });

  it('says what a buyer in the EU or the UK confirmed, and where their connection came from', () => {
    const { refundPolicyDisclosure, uncategorizedText } = disputeEvidence({
      ...RECORDS,
      ...{ consentedAt: at('04T19:59'), ipCountry: 'SE', taxCountry: 'SE', receiptAt: null },
    });
    expect(refundPolicyDisclosure).toContain(
      'On 2027-03-04 19:59 UTC the buyer also asked to get the game at once',
    );
    expect(uncategorizedText).toMatch(
      /\n\nCountry of the internet connection at the checkout: Sweden\nCountry of the billing address: Sweden$/,
    );
    expect(uncategorizedText).toMatch(/^What the buyer paid for:\n/);
  });

  it('puts first what we gave back already', () => {
    const refunds = [
      { at: at('06T10:00'), cents: 1000n, stripeRefundId: 're_1' },
      { at: at('07T10:00'), cents: 1969n, stripeRefundId: null },
    ];
    const all = disputeEvidence({ ...RECORDS, refunds });
    expect(all.uncategorizedText.split('\n').slice(0, 4)).toEqual([
      'We have refunded this payment in full:',
      '$10.00 on 2027-03-06 10:00 UTC (Stripe refund re_1)',
      '$19.69 on 2027-03-07 10:00 UTC, another way, since the card’s bank had sent our refund back to us',
      '',
    ]);
    expect(all.accessActivityLog).toContain('2027-03-06 10:00  Refunded $10.00 to the card.');
    // The bank sees no such credit on the card, so it reads how the buyer got it.
    expect(all.accessActivityLog).toContain(
      '2027-03-07 10:00  Refunded $19.69 another way, since the card’s bank had sent our refund back to us.',
    );
    const part = disputeEvidence({ ...RECORDS, refunds: refunds.slice(0, 1) });
    expect(part.uncategorizedText).toMatch(/^We have refunded \$10\.00 of this payment:\n/);
  });

  it('a second payment, and a game that nobody has played', () => {
    const { accessActivityLog } = disputeEvidence({
      ...RECORDS,
      ...{ second: true, downloads: [], activations: [], sessions: [], playedMinutes: 0 },
    });
    expect(accessActivityLog.split('\n')).toEqual([
      'All times are UTC.',
      '2027-03-04 20:00  Paid. The buyer had this game already, from another payment.',
      'The game has not been played so far.',
    ]);
  });

  it('keeps to what Stripe takes, however long somebody has played', () => {
    const sessions = Array.from({ length: 5000 }, (_, n) => ({
      ...{ at: new Date(RECORDS.paidAt.getTime() + n * 3_600_000), minutes: 1 + (n % 90) },
      ...{ version: '1.0.0', platform: 'macos' as const },
    }));
    const { accessActivityLog } = disputeEvidence({ ...RECORDS, sessions, playedMinutes: 9000 });
    expect(accessActivityLog.length).toBeLessThan(20_000);
    expect(accessActivityLog).toContain('(4803 more like these)');
    expect(accessActivityLog).toContain('Paid. The game was in the buyer’s library at once.');
    expect(accessActivityLog).toMatch(/Played for 150 hours in all\.$/);
  });
});
