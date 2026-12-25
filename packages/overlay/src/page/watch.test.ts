import { OVERLAY_RETRY_SECONDS } from '@sp/config';
import { beforeEach, describe, expect, it } from 'vitest';

import type { Layout, TicketAnswer } from '../contract';
import type { Around } from './api';
import { watch, type Kept } from './watch';

const LAYOUT: Layout = { alert: 'top_center', counter: 'top_right', calm: false, version: 0 };

/** The overlay's page with a clock that only the test moves, and an api that says what it is told. */
class Stage implements Around {
  now = 0;
  /** What was asked, with what it showed. */
  readonly asked: { path: string; shown: unknown; at: number }[] = [];
  readonly arranged: Layout[] = [];
  blanked = 0;
  kept: Kept | null = null;
  /** What the api answers next; the last one again and again. */
  answers: (() => Promise<Response>)[] = [];
  #timers = new Map<number, { at: number; run: () => void }>();
  #made = 0;

  ask = (path: string, init: RequestInit): Promise<Response> => {
    const { body } = init;
    this.asked.push({
      path,
      shown: typeof body === 'string' ? JSON.parse(body) : null,
      at: this.now / 1000,
    });
    const next = this.answers.length > 1 ? this.answers.shift() : this.answers[0];
    return next ? next() : Promise.reject(new TypeError('offline'));
  };
  later = (milliseconds: number, run: () => void) => {
    const id = (this.#made += 1);
    this.#timers.set(id, { at: this.now + milliseconds, run });
    return () => void this.#timers.delete(id);
  };
  elapsed = () => this.now;
  random = () => 1;

  start(token: string | null, kept: Kept | null = null): void {
    watch(this, {
      ...{ token, kept, keep: (next) => (this.kept = next) },
      screen: {
        arrange: (layout) => this.arranged.push(layout),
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
  (name: string, layout: Partial<Layout> = {}) =>
  async () =>
    Response.json({
      ...{ ticket: name, renew_after: 900, layout: { ...LAYOUT, ...layout } },
    } satisfies TicketAnswer);
const failing =
  (status: number, headers: Record<string, string> = {}) =>
  async () =>
    new Response('<h1>Bad gateway</h1>', { status, headers });

describe("the overlay's page (plan 9.7)", () => {
  let stage: Stage;
  beforeEach(() => {
    stage = new Stage();
  });
  const shown = () => stage.asked.map((asked) => asked.shown);

  it('shows its token once, and after that only tickets', async () => {
    stage.answers = [ticket('t1'), ticket('t2'), ticket('t3')];
    stage.start('spo_secret');
    await stage.pass(899);
    expect(stage.asked).toEqual([{ path: '/o/ticket', shown: { token: 'spo_secret' }, at: 0 }]);
    expect(stage.kept).toEqual({ ticket: 't1' });
    await stage.pass(901);
    expect(shown().slice(1)).toEqual([{ ticket: 't1' }, { ticket: 't2' }]);
    expect(stage.asked.map(({ at }) => at)).toEqual([0, 900, 1800]);
    expect(stage.kept).toEqual({ ticket: 't3' });
    expect(JSON.stringify([stage.kept, shown().slice(1)])).not.toContain('secret');
  });

  it('puts things where the streamer has them, and again only when they moved', async () => {
    stage.answers = [
      ticket('t1', { version: 4 }),
      ticket('t2', { version: 4 }),
      ticket('t3', { version: 5, calm: true }),
    ];
    stage.start('spo_secret');
    await stage.pass(2000);
    expect(stage.arranged).toEqual([
      { ...LAYOUT, version: 4 },
      { ...LAYOUT, version: 5, calm: true },
    ]);
  });

  it('tries again when it cannot reach us, longer each time, with the token it still has', async () => {
    stage.answers = [
      () => Promise.reject(new TypeError('offline')),
      failing(502),
      failing(503),
      failing(500),
      failing(404),
      async () => new Response('<h1>Sign in to the hotel</h1>', { status: 200 }),
      ticket('t1'),
    ];
    stage.start('spo_secret');
    await stage.pass(600);
    expect(new Set(shown().map((one) => JSON.stringify(one)))).toEqual(
      new Set(['{"token":"spo_secret"}']),
    );
    const waits = stage.asked.map(({ at }, i) => at - (stage.asked[i - 1]?.at ?? 0));
    expect(waits).toEqual([0, 5, 10, 20, 40, OVERLAY_RETRY_SECONDS, OVERLAY_RETRY_SECONDS]);
    expect(stage.kept).toEqual({ ticket: 't1' });
    expect(stage.blanked).toBe(0);
  });

  it('waits as long as the server asks it to, within reason', async () => {
    stage.answers = [
      failing(429, { 'retry-after': '90' }),
      failing(503, { 'retry-after': '86400' }),
      failing(503, { 'retry-after': 'soon' }),
      ticket('t1'),
    ];
    stage.start('spo_secret');
    await stage.pass(1000);
    expect(stage.asked.map(({ at }) => at)).toEqual([0, 90, 390, 410]);
  });

  it('gives up a request that nothing comes of, as after a night asleep', async () => {
    let cut = 0;
    stage.ask = (path, { signal }) => {
      stage.asked.push({ path, shown: null, at: stage.now / 1000 });
      return new Promise((_, reject) =>
        signal?.addEventListener('abort', () => {
          cut += 1;
          reject(new DOMException('aborted', 'AbortError'));
        }),
      );
    };
    stage.start('spo_secret');
    await stage.pass(21);
    expect([cut, stage.asked.map(({ at }) => at)]).toEqual([1, [0, 20]]);
  });

  it('goes blank for good once we say that its address was changed', async () => {
    stage.answers = [ticket('t1'), failing(401)];
    stage.start('spo_secret');
    await stage.pass(100_000);
    expect(shown()).toEqual([{ token: 'spo_secret' }, { ticket: 't1' }]);
    expect([stage.blanked, stage.kept]).toEqual([1, null]);
  });

  it('carries on with its ticket when the page is loaded again', async () => {
    stage.answers = [ticket('t2')];
    stage.start(null, { ticket: 't1' });
    await stage.pass(1);
    expect(shown()).toEqual([{ ticket: 't1' }]);
    expect(stage.kept).toEqual({ ticket: 't2' });
  });

  it('asks nothing without an address', async () => {
    stage.start(null);
    await stage.pass(100);
    expect(stage.asked).toEqual([]);
  });
});
