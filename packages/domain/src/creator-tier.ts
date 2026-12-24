import { FULL_TIER } from '@sp/config';

/**
 * The tier a channel gives its streamer (plan 9.2, PROPOSED P14). It is "full" for a channel that
 * was 30 days old when it signed up and had a stream or a video in the last 60 days, unless there
 * is a sign of fraud, and "limited" for any other. The code, the links and the commission are the
 * same in both.
 *
 * Some channels are not told at once. Twitch keeps past broadcasts only for those who ask it to, so
 * a channel without any may be live every night. Until its streamer has been with us for 60 days,
 * its tier stays open: they are limited, and the first stream we see makes them full.
 */

const DAY = 86_400_000;

export interface TierFacts {
  /** When the streamer proved that the channel is theirs. */
  provedAt: Date;
  /** When it was made; null while its platform does not show it. */
  madeAt: Date | null;
  /** Its latest stream or video that is known of. */
  activeAt: Date | null;
  /** Whether its platform shows all that it published, so that seeing none means there is none. */
  showsAll: boolean;
  /** Something about the streamer looks like fraud, and no founder has said that it is not. */
  fraud: boolean;
}

/** `open` is limited for now, and asked again. */
export type TierVerdict = 'full' | 'limited' | 'open';

export function tierVerdict(facts: TierFacts, now: Date): TierVerdict {
  const { provedAt, madeAt, activeAt, showsAll, fraud } = facts;
  const daysBefore = (at: Date, days: number) => new Date(at.getTime() - days * DAY);
  if (madeAt) {
    if (madeAt > daysBefore(provedAt, FULL_TIER.channelAgeDays)) return 'limited';
    const active = activeAt !== null && activeAt >= daysBefore(now, FULL_TIER.activeWithinDays);
    if (active && !fraud) return 'full';
    if (!active && showsAll) return 'limited';
  }
  return provedAt > daysBefore(now, FULL_TIER.activeWithinDays) ? 'open' : 'limited';
}
