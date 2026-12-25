import { beforeEach, describe, expect, it } from 'vitest';

import { alertQueue, type AlertQueue } from './queue';
import type { ShownAlert } from './view';

/** One second. */
const S = 1000;

/** The alerts of design 8.3 on a clock that only the test moves. */
describe("the overlay's alerts, one after the other (design 6.2, 8.3)", () => {
  let now = 0;
  let timers: { at: number; run: () => void }[] = [];
  /** What happened on the screen, and at which second. */
  let seen: [at: number, what: string][] = [];
  let queue: AlertQueue;

  const alert = (game: string, change: Partial<ShownAlert> = {}): ShownAlert => ({
    ...{ kind: 'sale', game, count: 1, test: false, code: 'MAYA', ...change },
  });
  const note = (what: string) => seen.push([now / S, what]);
  const words = ({ game, count, kind, test }: ShownAlert) =>
    [game, count > 1 ? count : '', kind === 'signup' ? 'launch' : '', test ? 'TEST' : '']
      .filter((word) => word !== '')
      .join(' ');

  /** Lets time pass, and everything happen that was to happen in it. */
  function pass(seconds: number): void {
    const end = now + seconds * S;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const [first] = timers;
      if (!first || first.at > end) break;
      timers.shift();
      now = first.at;
      first.run();
    }
    now = end;
  }

  let slept = 0;
  beforeEach(() => {
    now = slept = 0;
    timers = [];
    seen = [];
    queue = alertQueue(
      {
        later: (milliseconds, run) => {
          const timer = { at: now + milliseconds, run };
          timers.push(timer);
          return () => void (timers = timers.filter((other) => other !== timer));
        },
        today: () => now + slept,
      },
      {
        enter: (next) => note(`in ${words(next)}`),
        raise: (next) => note(`up ${words(next)}`),
        leave: () => note('out'),
      },
    );
  });

  it('shows one for 6 seconds, and nothing after it', () => {
    queue.add([alert('Horror')]);
    pass(60);
    expect(seen).toEqual([
      [0, 'in Horror'],
      [6, 'out'],
    ]);
    expect(timers).toEqual([]);
  });

  it('raises the number of the one that is there, and prolongs it once and no more', () => {
    queue.add([alert('Horror')]);
    pass(4);
    queue.add([alert('Horror', { count: 2 })]);
    pass(5);
    queue.add([alert('Horror')]);
    pass(60);
    expect(seen).toEqual([
      [0, 'in Horror'],
      [4, 'up Horror 3'],
      [9, 'up Horror 4'],
      // 6 seconds after the first of them, and never later than 12 after it came in.
      [10, 'out'],
    ]);
  });

  it('stays on the screen for twice its time at most, however many sales come in', () => {
    queue.add([alert('Horror')]);
    pass(5.9);
    for (let i = 0; i < 50; i += 1) {
      queue.add([alert('Horror')]);
      pass(0.1);
    }
    pass(60);
    const when = (is: string) => seen.flatMap(([at, what]) => (what.startsWith(is) ? [at] : []));
    expect(when('in')).toEqual([0]);
    expect(when('out')).toEqual([11.9]);
    expect(seen.at(-2)).toEqual([expect.any(Number), 'up Horror 51']);
  });

  it('has another game wait its turn, and starts it a moment after the first is gone', () => {
    queue.add([alert('Horror'), alert('Cozy')]);
    pass(60);
    expect(seen).toEqual([
      [0, 'in Horror'],
      [6, 'out'],
      [6.84, 'in Cozy'],
      [12.84, 'out'],
    ]);
  });

  it('makes one of what waits for the same game, and lets three wait at most', () => {
    queue.add([alert('Horror')]);
    queue.add([alert('Cozy'), alert('SZR'), alert('Cozy', { kind: 'signup' })]);
    // No room for a fourth; more of those that wait makes them bigger.
    queue.add([alert('SZR', { test: true }), alert('Cozy', { count: 4 }), alert('Horror')]);
    pass(60);
    expect(seen.map(([, what]) => what)).toEqual([
      ...['in Horror', 'up Horror 2', 'out'],
      ...['in Cozy 5', 'out', 'in SZR', 'out', 'in Cozy launch', 'out'],
    ]);
  });

  it('starts a new one for a sale that comes while the last is on its way out', () => {
    queue.add([alert('Horror')]);
    pass(6.1);
    queue.add([alert('Horror')]);
    pass(60);
    expect(seen).toEqual([
      [0, 'in Horror'],
      [6, 'out'],
      [6.84, 'in Horror'],
      [12.84, 'out'],
    ]);
  });

  it('shows nothing that is old when a computer wakes up', () => {
    queue.add([alert('Horror'), alert('Cozy')]);
    pass(1);
    slept = 8 * 3600 * S;
    pass(60);
    expect(seen).toEqual([
      [0, 'in Horror'],
      [6, 'out'],
    ]);
    // What comes in then is new.
    queue.add([alert('SZR')]);
    expect(seen.at(-1)).toEqual([61, 'in SZR']);
  });

  it('is empty at once when there is nothing more to show', () => {
    queue.add([alert('Horror'), alert('Cozy')]);
    pass(1);
    queue.clear();
    pass(60);
    expect(seen).toEqual([
      [0, 'in Horror'],
      [1, 'out'],
    ]);
    queue.clear();
    expect(seen).toHaveLength(2);
  });
});
