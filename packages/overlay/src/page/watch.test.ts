import { OVERLAY_RETRY_SECONDS } from '@sp/config';
import { beforeEach, describe, expect, it } from 'vitest';

import type { EventsAnswer, Layout, TicketAnswer } from '../contract';
import type { Around } from './api';
import { watch, type Kept } from './watch';

const LAYOUT: Layout = { alert: 'top_center', counter: 'top_right', calm: false, version: 0 };
const QUIET: EventsAnswer = { cursor: 'c0', code: 'MAYA', alerts: [], counter: null, layout: 0 };

type Answer = () => Promise<Response>;

/** The overlay's page with a clock that only the test moves, and an api that says what it is told. */
class Stage implements Around {
  now = 0;
  /** What was asked for a ticket, with what it showed. */
  readonly entered: { shown: unknown; at: number }[] = [];
  /** What was asked for news. */
  readonly polled: { path: string; ticket: string; tag: string | undefined; at: number }[] = [];
  readonly arranged: Layout[] = [];
  readonly told: EventsAnswer[] = [];
  blanked = 0;
  kept: Kept | null = null;
  /** What the api answers next to each; the last one again and again. */
  tickets: Answer[] = [];
  events: Answer[] = [news()];
  #timers = new Map<number, { at: number; run: () => void }>();
  #made = 0;

  ask = (path: string, init: RequestInit): Promise<Response> => {
    const at = this.now / 1000;
    const headers = new Headers(init.headers);
    if (path === '/o/ticket') {
      this.entered.push({ shown: JSON.parse(String(init.body)), at });
      return this.#next(this.tickets);
    }
    const [, ticket = ''] = (headers.get('authorization') ?? '').split('Bearer ');
    this.polled.push({ path, ticket, tag: headers.get('if-none-match') ?? undefined, at });
    return this.#next(this.events);
  };
  #next(answers: Answer[]): Promise<Response> {
    const next = answers.length > 1 ? answers.shift() : answers[0];
    return next ? next() : Promise.reject(new TypeError('offline'));
  }
  later = (milliseconds: number, run: () => void) => {
    const id = (this.#made += 1);
    this.#timers.set(id, { at: this.now + milliseconds, run });
    return () => void this.#timers.delete(id);
  };
  elapsed = () => this.now;
  today = () => this.now;
  random = () => 1;

  start(token: string | null, kept: Kept | null = null): void {
    watch(this, {
      ...{ token, kept, keep: (next) => (this.kept = next) },
      screen: {
        arrange: (layout) => this.arranged.push(layout),
        tell: (told) => this.told.push(told),
        blank: () => (this.blanked += 1),
      },
    });
  }

  /** Lets time pass, and everything happen that was to happen in it. */
  async pass(seconds: number): Promise<void> {
    const end = this.now + seconds * 1000;
    for (;;) {
      await new Promise((settled) => setTimeout(settled));
      const [first] = [...this.#timers].sort(([, a], [, b]) => a.at - b.at);
      if (!first || first[1].at > end) break;
      this.#timers.delete(first[0]);
      this.now = first[1].at;
      first[1].run();
    }
    this.now = end;
  }
}

const ticket =
  (name: string, layout: Partial<Layout> = {}): Answer =>
  async () =>
    Response.json({
      ...{ ticket: name, renew_after: 900, layout: { ...LAYOUT, ...layout } },
    } satisfies TicketAnswer);
function news(change: Partial<EventsAnswer> = {}, tag = 'a'): Answer {
  return async () => Response.json({ ...QUIET, ...change }, { headers: { etag: `"${tag}"` } });
}
const same: Answer = async () => new Response(null, { status: 304 });
const failing =
  (status: number, headers: Record<string, string> = {}): Answer =>
  async () =>
    new Response('<h1>Bad gateway</h1>', { status, headers });
const offline: Answer = () => Promise.reject(new TypeError('offline'));

/** The seconds between one and the next. */
const between = (asked: readonly { at: number }[]) =>
  asked.map(({ at }, i) => at - (asked[i - 1]?.at ?? 0));

describe("the overlay's page (plan 9.7)", () => {
  let stage: Stage;
  beforeEach(() => {
    stage = new Stage();
    stage.tickets = [ticket('t1')];
  });
  const shown = () => stage.entered.map((entered) => entered.shown);

  describe('its token and its tickets', () => {
    it('shows its token once, and after that only tickets', async () => {
      stage.tickets = [ticket('t1'), ticket('t2'), ticket('t3')];
      stage.start('spo_secret');
      await stage.pass(899);
      expect(stage.entered).toEqual([{ shown: { token: 'spo_secret' }, at: 0 }]);
      expect(stage.kept).toEqual({ ticket: 't1', cursor: 'c0' });
      await stage.pass(1000);
      expect(shown().slice(1)).toEqual([{ ticket: 't1' }, { ticket: 't2' }]);
      expect(stage.kept).toEqual({ ticket: 't3', cursor: 'c0' });
      expect(JSON.stringify([stage.kept, shown().slice(1), stage.polled])).not.toContain('secret');
    });

    it('tries again when it cannot reach us, longer each time, with the token it still has', async () => {
      stage.tickets = [
        ...[offline, failing(502), failing(503), failing(500), failing(404)],
        async () => new Response('<h1>Sign in to the hotel</h1>', { status: 200 }),
        ticket('t1'),
      ];
      stage.start('spo_secret');
      await stage.pass(600);
      expect(shown()).toEqual(Array(7).fill({ token: 'spo_secret' }));
      expect(between(stage.entered)).toEqual([
        ...[0, 5, 10, 20, 40, OVERLAY_RETRY_SECONDS, OVERLAY_RETRY_SECONDS],
      ]);
      expect([stage.kept?.ticket, stage.blanked]).toEqual(['t1', 0]);
    });

    it('waits as long as the server asks it to, within reason', async () => {
      stage.tickets = [
        failing(429, { 'retry-after': '90' }),
        failing(503, { 'retry-after': '86400' }),
        failing(503, { 'retry-after': 'soon' }),
        ticket('t1'),
      ];
      stage.start('spo_secret');
      await stage.pass(1000);
      expect(stage.entered.map(({ at }) => at)).toEqual([0, 90, 390, 410]);
    });

    it('gives up a request that nothing comes of, as after a night asleep', async () => {
      let cut = 0;
      const asked: number[] = [];
      stage.ask = (_path, { signal }) => {
        asked.push(stage.now / 1000);
        return new Promise((_, reject) =>
          signal?.addEventListener('abort', () => {
            cut += 1;
            reject(new DOMException('aborted', 'AbortError'));
          }),
        );
      };
      stage.start('spo_secret');
      await stage.pass(21);
      expect([cut, asked]).toEqual([1, [0, 20]]);
    });

    it('goes blank for good once we say that its address was changed', async () => {
      stage.tickets = [ticket('t1'), failing(401)];
      stage.events = [news(), failing(401)];
      stage.start('spo_secret');
      await stage.pass(100_000);
      expect(shown()).toEqual([{ token: 'spo_secret' }, { ticket: 't1' }]);
      expect([stage.blanked, stage.kept]).toEqual([1, null]);
      expect(stage.polled).toHaveLength(2);
    });

    it('carries on with its ticket when the page is loaded again, where it was', async () => {
      stage.tickets = [ticket('t2')];
      stage.start(null, { ticket: 't1', cursor: 'c7' });
      await stage.pass(1);
      expect(shown()).toEqual([{ ticket: 't1' }]);
      expect(stage.polled).toMatchObject([{ path: '/o/events?since=c7', ticket: 't2' }]);
    });

    it('starts anew with its address, whatever was kept', async () => {
      stage.start('spo_secret', { ticket: 't1', cursor: 'c7' });
      await stage.pass(1);
      expect(stage.polled).toMatchObject([{ path: '/o/events' }]);
    });

    it('asks nothing without an address', async () => {
      stage.start(null);
      await stage.pass(100);
      expect([stage.entered, stage.polled]).toEqual([[], []]);
    });
  });

  describe('asking what is new', () => {
    it('goes on from the last answer, and says which one it has', async () => {
      stage.events = [news({ cursor: 'c4' }, 'a'), same, news({ cursor: 'c5' }, 'b'), same];
      stage.start('spo_secret');
      await stage.pass(20);
      expect(stage.polled.map(({ path, tag }) => [path, tag])).toEqual([
        ['/o/events', undefined],
        ['/o/events?since=c4', '"a"'],
        ['/o/events?since=c4', '"a"'],
        ['/o/events?since=c5', '"b"'],
      ]);
      expect(stage.told.map(({ cursor }) => cursor)).toEqual(['c4', 'c5']);
      expect(stage.kept?.cursor).toBe('c5');
    });

    it('asks every 5 seconds after news, and up to every 10 while there is none', async () => {
      stage.events = [news(), ...Array<Answer>(8).fill(same), news(), same];
      stage.start('spo_secret');
      await stage.pass(100);
      expect(between(stage.polled)).toEqual([0, 5, 6, 7, 8, 9, 10, 10, 10, 10, 5, 6, 7]);
    });

    it('comes back by itself after a night offline, from where it was', async () => {
      stage.events = [news({ cursor: 'c4' })];
      stage.start('spo_secret');
      await stage.pass(1);
      stage.events = [offline];
      stage.tickets = [offline];
      await stage.pass(8 * 3600);
      // At most once a minute, and nothing taken off the screen or shown on it.
      expect(stage.polled.length + stage.entered.length).toBeLessThan(8 * 60 + 10);
      expect([stage.told.length, stage.blanked]).toEqual([1, 0]);
      stage.events = [news({ cursor: 'c9' })];
      stage.tickets = [ticket('t2')];
      stage.polled.length = 0;
      await stage.pass(OVERLAY_RETRY_SECONDS);
      expect(stage.polled[0]).toMatchObject({ path: '/o/events?since=c4', ticket: 't2' });
      expect(stage.told.at(-1)?.cursor).toBe('c9');
    });

    it('gets a new ticket when its own is too old, without a rush', async () => {
      stage.tickets = [ticket('t1'), ticket('t2')];
      stage.events = [news(), failing(401), news()];
      stage.start('spo_secret');
      await stage.pass(20);
      expect(stage.entered.map(({ at }) => at)).toEqual([0, 10]);
      expect(stage.polled.map(({ ticket: of, at }) => [of, at]).slice(0, 3)).toEqual([
        ['t1', 0],
        ['t1', 5],
        ['t2', 10],
      ]);
      // Never two that take turns without a pause between them.
      stage.events = [failing(401)];
      stage.polled.length = 0;
      await stage.pass(600);
      expect(stage.polled.length).toBeLessThan(20);
    });

    it('puts things where the streamer has moved them, with the next question', async () => {
      stage.tickets = [ticket('t1', { version: 4 }), ticket('t2', { version: 5, calm: true })];
      stage.events = [news({ layout: 4 }), news({ layout: 5 }, 'b'), same];
      stage.start('spo_secret');
      await stage.pass(60);
      expect(stage.arranged).toEqual([
        { ...LAYOUT, version: 4 },
        { ...LAYOUT, version: 5, calm: true },
      ]);
      expect(stage.entered.map(({ at }) => at)).toEqual([0, 10]);
    });

    it('goes on after something in it went wrong', async () => {
      const problems: unknown[] = [];
      stage.events = [news({ cursor: 'c1' }), news({ cursor: 'c2' })];
      watch(stage, {
        ...{ token: 'spo_secret', kept: null, keep: () => undefined },
        screen: {
          arrange: () => undefined,
          blank: () => undefined,
          tell: () => {
            problems.push(1);
            if (problems.length === 1) throw new Error('a mistake of ours');
          },
        },
      });
      await stage.pass(20);
      expect(problems.length).toBeGreaterThan(1);
    });
  });
});
