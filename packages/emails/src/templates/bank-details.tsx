import { formatMoney } from '@sp/ui/format';

import { PayoutBar, type PayoutBarProps } from '../payout-bar';
import { NumbersEmail, type NumbersEmailProps } from './numbers';

/** What waits for a streamer whose bank details we do not have, as their dashboard shows it. */
export interface WaitingMoney {
  pendingCents: bigint;
  /** Cleared, and for the first payout also what only that keeps back. */
  clearedCents: bigint;
}

export interface BankDetailsEmailProps extends Pick<NumbersEmailProps, 'company' | 'origin'> {
  money: WaitingMoney;
  bar: PayoutBarProps;
  /** The page on their dashboard where they add them. */
  detailsUrl: string;
}

export const BANK_DETAILS_SUBJECT = 'Where should we send your money?';

/**
 * "Bank details needed" (plan 7.4, 11.4; design 10.2 Numbers), once there is money for a streamer
 * and nowhere to send it. It asks for nothing but a visit to the dashboard: we never take bank details
 * by email, and it says so, since a forged one would.
 */
export function BankDetailsEmail({ money, bar, detailsUrl, ...rest }: BankDetailsEmailProps) {
  const { pendingCents, clearedCents } = money;
  // Once something has cleared, that is the news.
  const cleared = clearedCents > 0n;
  return (
    <NumbersEmail
      {...rest}
      subject={BANK_DETAILS_SUBJECT}
      preheader="Add your bank details on your dashboard. We never ask for them by email."
      title="Add your bank details."
      figure={`${formatMoney(cleared ? clearedCents : pendingCents)} ${cleared ? 'cleared' : 'pending'}`}
      paragraphs={[
        'There’s money with your name on it, and we don’t know yet where to send it. Tell us once, on your dashboard, and it goes out with the first payout you’re due.',
        'We never ask for bank details by email or in a message. If one of them asks for yours, it isn’t from us.',
      ]}
      rows={
        cleared && pendingCents > 0n
          ? [
              { label: 'Cleared', value: formatMoney(clearedCents) },
              { label: 'Pending', value: formatMoney(pendingCents) },
            ]
          : []
      }
      button={{ label: 'Add bank details', href: detailsUrl }}
    >
      <PayoutBar {...bar} />
    </NumbersEmail>
  );
}
