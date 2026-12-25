import { OVERLAY_POLL_SECONDS, OVERLAY_RETRY_SECONDS } from '@sp/config/overlay';

import type { Layout, TicketRequest } from '../contract';
import { getPass, type Around, type Pass } from './api';

/** What the page must not lose when it is loaded again. The token is not among it. */
export interface Kept {
  ticket: string;
}

/** What the page shows. It is empty until it knows better, and whenever it does not. */
export interface Screen {
  /** Puts things where the streamer wants them now. */
  arrange(layout: Layout): void;
  /** Takes everything away, for good. */
  blank(): void;
}

export interface Start {
  /** From the address; null when the page was loaded again. */
  token: string | null;
  kept: Kept | null;
  /** Keeps what a new load of the page needs, and leaves no token in the address. */
  keep(kept: Kept | null): void;
  screen: Screen;
}

/** The longest that the server can have an overlay wait. */
const PATIENT_SECONDS = 300;

/**
 * Keeps the overlay going for as long as its page is open. It shows its token once, forgets it, and
 * from then on lives on tickets, each good for the next. Whatever goes wrong on the way, it tries
 * again after a while, longer each time, and says nothing about it on the stream. It ends when we
 * tell it that its address was changed.
 */
export function watch(around: Around, { token, kept, keep, screen }: Start): void {
  let shown: TicketRequest | null = token === null ? kept && { ticket: kept.ticket } : { token };
  let pass: Pass | null = null;
  let arranged: number | null = null;
  let failures = 0;

  const again = (seconds: number) => around.later(seconds * 1000, () => void turn());

  /** Seconds to the next try after a failure: spread out, so that not all overlays come at once. */
  const pause = (after: number): number => {
    const patient = Math.min(OVERLAY_RETRY_SECONDS, OVERLAY_POLL_SECONDS.min * 2 ** failures);
    failures += 1;
    return Math.max(patient * (0.8 + 0.2 * around.random()), Math.min(after, PATIENT_SECONDS));
  };

  async function turn(): Promise<void> {
    if (!shown) return;
    if (!pass || around.elapsed() >= pass.until) {
      const heard = await getPass(around, shown);
      if ('refused' in heard) {
        shown = pass = null;
        keep(null);
        screen.blank();
        return;
      }
      if ('silent' in heard) {
        again(pause(heard.after));
        return;
      }
      pass = heard.answer;
      shown = { ticket: pass.ticket };
      keep({ ticket: pass.ticket });
      if (pass.layout.version !== arranged) screen.arrange(pass.layout);
      arranged = pass.layout.version;
    }
    failures = 0;
    again((pass.until - around.elapsed()) / 1000);
  }

  void turn();
}
