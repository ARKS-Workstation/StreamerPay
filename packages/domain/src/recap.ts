/**
 * What the recap of a stream or a video says beside its amounts (plan 9.10, design 7.2, 10.2): the
 * card on the dashboard and the email have the same words.
 */

/** What `streamerRecaps` in @sp/db says of one, as far as the words go by it. */
export interface RecapFacts {
  platform: 'twitch' | 'youtube';
  sales: number;
  cents: bigint;
  pendingCents: bigint;
  heldCents: bigint;
  later: number;
}

export interface RecapText {
  /** In place of the figures, when there are none yet. */
  nothing: string | null;
  /** What the amount is. */
  money: string;
  /** What to know of the figures. No amount in any of them. */
  notes: string[];
}

const count = (sales: number): string => `${sales} more ${sales === 1 ? 'sale' : 'sales'}`;

export function recapText(recap: RecapFacts): RecapText {
  const { platform, sales, cents, pendingCents, heldCents, later } = recap;
  const noun = platform === 'twitch' ? 'stream' : 'video';
  const since = later > 0 ? [`${count(later)} came later, through its own link.`] : [];
  if (sales === 0) {
    return {
      nothing:
        later > 0
          ? 'No sales by an hour after the stream.'
          : `No sales from this one yet. Sales can arrive for days after a ${noun}.`,
      money: 'Pending',
      notes: since,
    };
  }
  return {
    nothing: null,
    money: pendingCents === cents ? 'Pending' : 'Your share',
    notes: [
      ...(heldCents > 0n ? ['Some of it is on hold. Your Money page says why.'] : []),
      ...(pendingCents > 0n && pendingCents < cents ? ['Some of it is still pending.'] : []),
      ...since,
    ],
  };
}
