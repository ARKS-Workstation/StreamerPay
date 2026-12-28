import {
  DEFAULT_LOCALE,
  DEFAULT_TIME_ZONE,
  formatDate,
  formatMoney,
  knownTimeZone,
} from '@sp/ui/format';

import { Paragraph, SmallPrint } from './parts';
import { light } from './styles';

/**
 * How an email writes dates (design 4.3): the day that a moment falls on where its reader is, by the
 * time zone last saved for their account, else in UTC; and a day of the calendar, which is the same
 * everywhere.
 */
export function emailDates(savedZone: string | null) {
  const dayIn = (timeZone: string) => (at: Date) =>
    formatDate(at, { locale: DEFAULT_LOCALE, timeZone });
  return {
    moment: dayIn(knownTimeZone(savedZone) ?? DEFAULT_TIME_ZONE),
    day: dayIn(DEFAULT_TIME_ZONE),
  };
}
export type EmailDates = ReturnType<typeof emailDates>;

/** How far a streamer is from their next payout, as `payoutBar` in @sp/domain has it. */
export interface PayoutBarProps {
  label: string;
  facts: readonly string[];
  /** Whole percents of what a payout takes: what cleared, and that with what is pending. */
  cleared: number;
  total: number;
  /** The amounts behind them, from the ledger. */
  clearedCents: bigint;
  pendingCents: bigint;
  minimumCents: bigint;
}

/**
 * The payout bar in an email (design 10.2 Numbers): a table of three cells, and above and under it
 * words that say the same, for whoever sees no colours or hears it read out. The colours are those
 * of the light theme, as for every money state in an email.
 */
export function PayoutBar({
  label,
  facts,
  cleared,
  total,
  clearedCents,
  pendingCents,
  minimumCents,
}: PayoutBarProps) {
  // The whole bar is what a payout takes, or what there is when that is more.
  const track = Math.max(100, total);
  const share = (percent: number) => Math.round((percent / track) * 100);
  const [done, there] = [share(cleared), share(total)];
  const cells = [
    { part: 'cleared', width: done, colour: light['money-cleared'] },
    { part: 'pending', width: there - done, colour: light['money-pending'] },
    { part: 'rest', width: 100 - there, colour: light['surface-3'] },
  ].filter(({ width }) => width > 0);
  const amounts = [
    `Cleared ${formatMoney(clearedCents)}`,
    `pending ${formatMoney(pendingCents)}`,
    `of ${formatMoney(minimumCents)}`,
  ].join(', ');
  return (
    <>
      <Paragraph>{label}</Paragraph>
      <table
        aria-hidden="true"
        role="presentation"
        width="100%"
        cellPadding={0}
        cellSpacing={0}
        border={0}
        data-payout-bar=""
        data-skip-in-text="true"
        style={{ width: '100%', margin: '0 0 8px', borderCollapse: 'collapse' }}
      >
        <tbody>
          <tr>
            {cells.map(({ part, width, colour }) => (
              <td
                key={part}
                width={`${width}%`}
                height={8}
                data-bar={part}
                style={{
                  width: `${width}%`,
                  height: '8px',
                  backgroundColor: colour,
                  fontSize: '1px',
                  lineHeight: '8px',
                }}
              >
                &nbsp;
              </td>
            ))}
          </tr>
        </tbody>
      </table>
      <SmallPrint>{[amounts, ...facts].join(' · ')}</SmallPrint>
    </>
  );
}
