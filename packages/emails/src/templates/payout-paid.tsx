import { DEFAULT_LOCALE, DEFAULT_TIME_ZONE, formatMoney } from '@sp/ui/format';

import { SmallPrint, type FigureRow } from '../parts';
import { MONO } from '../styles';
import { NumbersEmail, type NumbersEmailProps } from './numbers';

/** A payout that left our bank: amounts from its own lines in the ledger. */
export interface SentPayout {
  /** The month of its batch: '2027-02-01'. */
  period: string;
  amountCents: bigint;
  /** The bank's reference for the transfer. */
  reference: string;
  paidAt: Date;
  /** How many sales it pays their own commission for. */
  sales: number;
  commissionCents: bigint;
  boostCents: bigint;
  referralCents: bigint;
  /** What refunds and disputes took back, below zero; above it when they gave more back than that. */
  takenBackCents: bigint;
}

export interface PayoutPaidEmailProps extends Pick<
  NumbersEmailProps,
  'company' | 'origin' | 'invite'
> {
  payout: SentPayout;
  /** The end of the number of the account that it went to: `•••• 4821`. */
  ending: string;
  dashboardUrl: string;
}

export const payoutPaidSubject = ({ amountCents }: Pick<SentPayout, 'amountCents'>): string =>
  `Paid ${formatMoney(amountCents)}`;

const inUtc = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(DEFAULT_LOCALE, { ...options, timeZone: DEFAULT_TIME_ZONE });
const month = inUtc({ month: 'long' });
const day = inUtc({ dateStyle: 'medium' });

function figures(payout: SentPayout): FigureRow[] {
  const { sales, amountCents, takenBackCents } = payout;
  const parts: [string, bigint][] = [
    [`Commission, ${sales} ${sales === 1 ? 'sale' : 'sales'}`, payout.commissionCents],
    ['Launch boost', payout.boostCents],
    ['Referral share', payout.referralCents],
    [
      // A dispute we won, or a refund that failed, after an earlier payout had paid for it.
      takenBackCents < 0n
        ? 'Taken back by refunds and disputes'
        : 'Given back after a refund or dispute',
      takenBackCents,
    ],
  ];
  return [
    ...parts
      .filter(([, cents]) => cents !== 0n)
      .map(([label, cents]) => ({ label, value: formatMoney(cents) })),
    { label: 'Payout', value: formatMoney(amountCents), total: true },
  ];
}

/**
 * "Paid $X" (plan 7.2 step 5, Creator Terms 15.1 (d)): what we sent and where to, what it is made of, and
 * the bank's reference to ask for it by. It names no buyer, and of invited streamers only what they come to
 * together.
 */
export function PayoutPaidEmail({ payout, ending, dashboardUrl, ...rest }: PayoutPaidEmailProps) {
  const of = month.format(new Date(`${payout.period}T00:00:00Z`));
  return (
    <NumbersEmail
      {...rest}
      subject={payoutPaidSubject(payout)}
      preheader={`Your ${of} payout is on its way to your bank.`}
      title="Payout sent."
      figure={formatMoney(payout.amountCents)}
      paragraphs={[
        `Your ${of} payout is on its way to your bank. Banks need time, often a few days for transfers abroad.`,
      ]}
      rows={figures(payout)}
      button={{ label: 'Open your dashboard', href: dashboardUrl }}
    >
      <SmallPrint>
        Sent on {day.format(payout.paidAt)} to{' '}
        <span style={{ fontFamily: MONO }}>•••• {ending}</span>
      </SmallPrint>
      <SmallPrint>
        Bank reference
        <br />
        <span style={{ fontFamily: MONO }}>{payout.reference}</span>
      </SmallPrint>
    </NumbersEmail>
  );
}
