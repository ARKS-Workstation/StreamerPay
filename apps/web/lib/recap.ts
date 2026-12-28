import { streamerRecaps, type Recap } from '@sp/db';
import { recapText, shownVideoTitle, type RecapText } from '@sp/domain';
import { formatDate } from '@sp/ui/format';
import type postgres from 'postgres';

import type { CreatorMoney, MoneyReader, PayoutBarView } from './money';

/** The recap of a stream or a video as the dashboard shows it (plan 9.10, design 7.2 Recap card). */
export interface RecapView {
  /** "Last stream: Night one", or its day when it has no title that can be read. */
  heading: string;
  text: RecapText;
  sales: number;
  /** Null while streamer-safe mode keeps it back. */
  cents: bigint | null;
  /** What one of their last streams brought, on average; null without one before it. */
  average: { sales: string; cents: bigint | null } | null;
}

export function recapView(recap: Recap, { dates, hide }: MoneyReader): RecapView {
  const { platform, title, at, sales, cents, average } = recap;
  const name = shownVideoTitle(title) ?? formatDate(at, dates);
  return {
    heading: `Last ${platform === 'twitch' ? 'stream' : 'video'}: ${name}`,
    text: recapText(recap),
    sales,
    cents: hide(cents),
    average: average && { sales: String(average.sales), cents: hide(average.cents) },
  };
}

/**
 * How far it is to a payout, in the words of the payout bar. Null until they have sold something: till
 * then those words are about the bar itself, which is not on the card.
 */
export const recapPayoutLine = (
  { progress }: Pick<CreatorMoney, 'progress'>,
  { label }: Pick<PayoutBarView, 'label'>,
): string | null => (progress.sells ? label : null);

/** The recap for Home: the latest one, until their next stream begins. */
export async function latestRecap(
  sql: postgres.Sql | postgres.TransactionSql,
  of: { creatorId: string; now: Date },
): Promise<Recap | null> {
  const [recap] = await streamerRecaps(sql, of, { latest: true });
  return recap ?? null;
}
