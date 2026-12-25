import { formatMoney } from '@sp/ui/format';

import { PayoutBar, type PayoutBarProps } from '../payout-bar';
import type { FigureRow } from '../parts';
import { NumbersEmail, type NumbersEmailProps } from './numbers';

/** The first sale of a streamer's that is theirs, line by line from the ledger. */
export interface ClearedSale {
  game: string;
  commissionCents: bigint;
  /** What the launch boost adds (T18). */
  boostCents: bigint;
  /** Both together, as the ledger has it. */
  cents: bigint;
}

export interface FirstSaleClearedEmailProps extends Pick<
  NumbersEmailProps,
  'company' | 'origin' | 'invite'
> {
  sale: ClearedSale;
  bar: PayoutBarProps;
  dashboardUrl: string;
}

export const firstSaleClearedSubject = ({ cents }: Pick<ClearedSale, 'cents'>): string =>
  `First sale cleared: ${formatMoney(cents)} is yours`;

/**
 * The first sale of a streamer's whose refund window is over (plan 11.4, 12.7; design 9.3, 10.2
 * Numbers): what it brings them, and how far that is to a payout. It says nothing of who bought.
 */
export function FirstSaleClearedEmail({
  sale,
  bar,
  dashboardUrl,
  ...rest
}: FirstSaleClearedEmailProps) {
  const { game, commissionCents, boostCents, cents } = sale;
  const rows: FigureRow[] =
    boostCents === 0n
      ? []
      : [
          { label: `Commission, ${game}`, value: formatMoney(commissionCents) },
          { label: 'Launch boost', value: formatMoney(boostCents) },
          { label: 'Yours', value: formatMoney(cents), total: true },
        ];
  return (
    <NumbersEmail
      {...rest}
      subject={firstSaleClearedSubject(sale)}
      preheader="The refund window is over. GG."
      title="First sale cleared."
      figure={formatMoney(cents)}
      paragraphs={[
        `Somebody bought ${game} with your code, and the time for a refund is over. This is yours now. GG.`,
      ]}
      rows={rows}
      button={{ label: 'Open your dashboard', href: dashboardUrl }}
    >
      <PayoutBar {...bar} />
    </NumbersEmail>
  );
}
