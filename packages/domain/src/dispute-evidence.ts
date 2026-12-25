import type { DisputeEvidence, DisputeRecords } from './disputes';

/**
 * What a bank reads when a buyer disputes a payment (plan 6.7; Refund Policy 14.4, Privacy Policy
 * 8.4): the receipt, the downloads, the activations, the playtime and the country. Whoever decides
 * there knows nothing of us and has little time, so it is plain sentences and a list by the clock.
 *
 * It says only what our records say, and nothing that names the buyer: Stripe has their address.
 */

/** Stripe takes 20,000 characters for each text. */
const MOST = 20_000;
/** Of a long list, so many lines from its beginning and as many from its end. */
const LINES = 100;

const PLATFORM = { windows: 'Windows', macos: 'macOS' } as const;
const countries = new Intl.DisplayNames('en', { type: 'region' });
const countryName = (code: string) => countries.of(code) ?? code;

const day = (date: Date) =>
  date.toLocaleDateString('en-US', {
    ...{ month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' },
  });
/** "2027-03-04 20:15": it sorts as it reads, and nobody takes the month for the day. */
const minute = (date: Date) => date.toISOString().slice(0, 16).replace('T', ' ');
const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const length = (minutes: number) =>
  [
    ...(minutes >= 60 ? [count(Math.floor(minutes / 60), 'hour')] : []),
    ...(minutes % 60 > 0 || minutes === 0 ? [count(minutes % 60, 'minute')] : []),
  ].join(' and ');
/** Exactly, as every amount: it never passes through a float. */
const money = (cents: bigint) => {
  const amount = cents < 0n ? -cents : cents;
  return `${cents < 0n ? '-' : ''}$${amount / 100n}.${(amount % 100n).toString().padStart(2, '0')}`;
};

/** How a refund went that the card's bank had sent back to us (Refund Policy 9.6). */
const OTHER_WAY = 'another way, since the card’s bank had sent our refund back to us';

/** Everything that happened, by the clock. */
function log({ paidAt, second, downloads, activations, sessions, ...records }: DisputeRecords) {
  const { playedMinutes, refunds } = records;
  const events = [
    {
      at: paidAt,
      says: second
        ? 'Paid. The buyer had this game already, from another payment.'
        : 'Paid. The game was in the buyer’s library at once.',
    },
    ...downloads.map(({ at, version, platform }) => ({
      at,
      says: `Downloaded version ${version} for ${PLATFORM[platform]}.`,
    })),
    ...activations.map(({ at, platform }) => ({
      at,
      says: `Activated on a computer with ${PLATFORM[platform]}, by somebody who was signed in to the buyer’s account.`,
    })),
    ...sessions.map(({ at, minutes, version, platform }) => ({
      at,
      says: `Played for ${length(minutes)} (version ${version}, ${PLATFORM[platform]}).`,
    })),
    ...refunds.map(({ at, cents, stripeRefundId }) => ({
      at,
      says: `Refunded ${money(cents)} ${stripeRefundId ? 'to the card' : OTHER_WAY}.`,
    })),
  ]
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .map(({ at, says }) => `${minute(at)}  ${says}`);
  const left = events.length - 2 * LINES;
  const listed =
    left > 0
      ? [...events.slice(0, LINES), `(${left} more like these)`, ...events.slice(-LINES)]
      : events;
  return [
    'All times are UTC.',
    ...listed,
    playedMinutes > 0
      ? `Played for ${length(playedMinutes)} in all.`
      : 'The game has not been played so far.',
  ].join('\n');
}

function policy({ agreed, consentedAt }: DisputeRecords): string {
  const { buyerTerms, refundPolicy, refundWindowDays, refundMaxPlayMinutes } = agreed;
  return [
    `Before paying, the buyer agreed to our Buyer Terms (version ${buyerTerms}) and our Refund Policy (version ${refundPolicy}), which the checkout page links to.`,
    `The policy gives the money back within ${refundWindowDays} days of the purchase if the game was played for less than ${length(refundMaxPlayMinutes)}. Refunds are asked for in the buyer’s library on our site.`,
    ...(consentedAt
      ? [
          `On ${minute(consentedAt)} UTC the buyer also asked to get the game at once, and confirmed that they lose the right to withdraw with the download.`,
        ]
      : []),
  ].join('\n');
}

function receipt(records: DisputeRecords): string {
  const { orderId, game, paidAt, receiptAt, listPriceCents, discountCents } = records;
  const { taxCents, totalCents, ipCountry, taxCountry, refunds, second } = records;
  const amounts: [string, bigint][] = [
    [game, listPriceCents],
    ...(discountCents > 0n ? [['Discount', -discountCents] as [string, bigint]] : []),
    ['Sales tax', taxCents],
    ['Paid', totalCents],
  ];
  const given = refunds.reduce((sum, { cents }) => sum + cents, 0n);
  return [
    ...(given > 0n
      ? [
          `We have refunded ${given === totalCents ? 'this payment in full' : `${money(given)} of this payment`}:`,
          ...refunds.map(
            ({ at, cents, stripeRefundId }) =>
              `${money(cents)} on ${minute(at)} UTC${stripeRefundId ? ` (Stripe refund ${stripeRefundId})` : `, ${OTHER_WAY}`}`,
          ),
          '',
        ]
      : []),
    receiptAt && !second
      ? `Our receipt, sent to the buyer by email on ${minute(receiptAt)} UTC:`
      : 'What the buyer paid for:',
    `Order ${orderId}, paid on ${minute(paidAt)} UTC`,
    ...amounts.map(([what, cents]) => `${what}: ${money(cents)}`),
    ...(ipCountry || taxCountry ? [''] : []),
    ...(ipCountry
      ? [`Country of the internet connection at the checkout: ${countryName(ipCountry)}`]
      : []),
    ...(taxCountry ? [`Country of the billing address: ${countryName(taxCountry)}`] : []),
  ].join('\n');
}

export function disputeEvidence(records: DisputeRecords): DisputeEvidence {
  const evidence: DisputeEvidence = {
    productDescription: `${records.game}, a video game for computers. It is sold as a download, with a license for the buyer’s account that has no end date. Nothing is shipped.`,
    serviceDate: day(records.paidAt),
    accessActivityLog: log(records),
    refundPolicyDisclosure: policy(records),
    uncategorizedText: receipt(records),
  };
  return Object.fromEntries(
    Object.entries(evidence).map(([field, text]) => [field, text.slice(0, MOST)]),
  ) as unknown as DisputeEvidence;
}
