import { OVERLAY_POLL_SECONDS, OVERLAY_RETRY_SECONDS } from '@sp/config/overlay';

import type { EventsAnswer, Layout, TicketRequest } from '../contract';
import { getNews, getPass, type Around, type Pass, type Read } from './api';

/** What the page must not lose when it is loaded again. The token is not among it. */
export interface Kept {
  ticket: string;
  cursor: string | null;
}

/** What the page shows. It is empty until it knows better, and whenever it does not. */
export interface Screen {
  /** Puts things where the streamer wants them now. */
  arrange(layout: Layout): void;
  /** Shows what is new. */
  tell(news: EventsAnswer): void;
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
 * from then on lives on tickets, each good for the next. Every few seconds it asks what is new, less
 * often while that is nothing. Whatever goes wrong on the way, it tries again after a while, longer
 * each time, and says nothing about it on the stream. It ends when we tell it that its address was
 * changed.
 */
export function watch(around: Around, { token, kept, keep, screen }: Start): void {
  let shown: TicketRequest | null = token === null ? kept && { ticket: kept.ticket } : { token };
  let pass: Pass | null = null;
  let read: Read = { cursor: token === null ? (kept?.cursor ?? null) : null, tag: null };
  let arranged: number | null = null;
  let failures = 0;
  /** How often in a row there was nothing new. */
  let still = 0;

  const again = (seconds: number) =>
    around.later(seconds * 1000, () => {
      // Whatever happens in a turn, there is a next one.
      turn().catch(() => again(pause()));
    });

  /** Seconds to the next try after a failure: spread out, so that not all overlays come at once. */
  const pause = (after = 0): number => {
    const patient = Math.min(OVERLAY_RETRY_SECONDS, OVERLAY_POLL_SECONDS.min * 2 ** failures);
    failures += 1;
    return Math.max(patient * (0.8 + 0.2 * around.random()), Math.min(after, PATIENT_SECONDS));
  };

  const keepOn = () => pass && keep({ ticket: pass.ticket, cursor: read.cursor });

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
      keepOn();
      if (pass.layout.version !== arranged) screen.arrange(pass.layout);
      arranged = pass.layout.version;
    }
    const heard = await getNews(around, pass.ticket, read);
    if (!('answer' in heard)) {
      // A ticket that is too old, or was closed: the next turn shows it for a new one.
      if ('refused' in heard) pass = null;
      again(pause('silent' in heard ? heard.after : 0));
      return;
    }
    failures = 0;
    still = heard.answer ? 0 : still + 1;
    if (heard.answer) {
      const { news, tag } = heard.answer;
      read = { cursor: news.cursor, tag };
      keepOn();
      // Things have moved: a new ticket says where to, with the next turn.
      if (news.layout !== pass.layout.version) pass.until = 0;
      screen.tell(news);
    }
    again(Math.min(OVERLAY_POLL_SECONDS.min + still, OVERLAY_POLL_SECONDS.max));
  }

  again(0);
}
