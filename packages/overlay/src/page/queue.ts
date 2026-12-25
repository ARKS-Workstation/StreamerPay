import { OVERLAY_FRESH_SECONDS } from '@sp/config/overlay';
import { duration, hold } from '@sp/ui/tokens';

import type { Around } from './api';
import type { ShownAlert } from './view';

/** How many alerts wait their turn at most (design 8.3). */
const ROOM = 3;

/** Between an alert that has gone and the next one, in milliseconds (design 6.2). */
const REST = 600;

/** Where alerts are shown, one at a time. */
export interface AlertStage {
  /** A new one comes in. */
  enter(alert: ShownAlert): void;
  /** The one that is there has a higher number now. */
  raise(alert: ShownAlert): void;
  /** It goes out, which takes `duration.m`. */
  leave(): void;
}

export interface AlertQueue {
  add(alerts: readonly ShownAlert[]): void;
  /** Takes away what is there and what waits. */
  clear(): void;
}

/** Whether two alerts say the same but for the number. */
const same = (a: ShownAlert, b: ShownAlert): boolean =>
  a.kind === b.kind && a.game === b.game && a.test === b.test && a.code === b.code;

const more = (alert: ShownAlert, count: number): ShownAlert => ({
  ...alert,
  count: alert.count + count,
});

/**
 * Shows alerts one after the other (design 8.3). More of the one on the screen raise its number and
 * give it its full time once more, but only once, so that none stays longer than twice that. More of
 * one that waits make that one bigger. When three wait, others are dropped: the counter has them.
 *
 * An alert says that somebody "just got" a game. So one that has waited for two minutes, on a
 * computer that slept, is not shown any more.
 */
export function alertQueue(
  { later, today }: Pick<Around, 'later' | 'today'>,
  stage: AlertStage,
): AlertQueue {
  let showing: { alert: ShownAlert; prolonged: boolean; stay: () => void } | null = null;
  let waiting: { alert: ShownAlert; since: number }[] = [];
  /** The last one is on its way out, or has just gone. */
  let resting = false;

  const leave = () => {
    showing = null;
    resting = true;
    stage.leave();
    later(duration.m + REST, () => {
      resting = false;
      next();
    });
  };

  const next = () => {
    if (showing || resting) return;
    const [first, ...others] = waiting.filter(
      ({ since }) => today() - since < OVERLAY_FRESH_SECONDS * 1000,
    );
    waiting = others;
    if (!first) return;
    showing = { alert: first.alert, prolonged: false, stay: later(hold.alert, leave) };
    stage.enter(first.alert);
  };

  const take = (alert: ShownAlert) => {
    if (showing && same(showing.alert, alert)) {
      showing.alert = more(showing.alert, alert.count);
      if (!showing.prolonged) {
        showing.stay();
        showing.stay = later(hold.alert, leave);
        showing.prolonged = true;
      }
      stage.raise(showing.alert);
      return;
    }
    const queued = waiting.find((one) => same(one.alert, alert));
    if (queued) queued.alert = more(queued.alert, alert.count);
    else if (waiting.length < ROOM) waiting.push({ alert, since: today() });
  };

  return {
    add: (alerts) => {
      for (const alert of alerts) {
        take(alert);
        next();
      }
    },
    clear: () => {
      waiting = [];
      if (!showing) return;
      showing.stay();
      leave();
    },
  };
}
