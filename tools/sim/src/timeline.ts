export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

interface Turn {
  at: number;
  /** The one that was planned first goes first. */
  nth: number;
  take: () => void;
}

/**
 * The simulation's clock. Whoever takes part, a buyer or a job, is a function that says when it goes on
 * (`until`, `wait`). One of them runs at a time, and the clock jumps from one turn to the next, so the
 * same month always happens in the same order.
 */
export class Timeline {
  private turns: Turn[] = [];
  private planned = 0;
  private at: number;
  private rest: () => void = () => undefined;
  private failure: { error: unknown } | null = null;

  /** Runs after each turn, at its moment, before the next one. */
  after: () => void = () => undefined;

  constructor(start: Date) {
    this.at = start.getTime();
  }

  get now(): Date {
    return new Date(this.at);
  }

  /** Somebody who takes part from then on. What they throw ends the simulation. */
  join(at: Date, life: () => Promise<void>): void {
    this.plan(at, () => {
      life().then(
        () => this.rest(),
        (error: unknown) => {
          this.failure ??= { error };
          this.rest();
        },
      );
    });
  }

  /** Lets the others go on until then. Only for whoever has the turn. */
  until(at: Date): Promise<void> {
    return new Promise((resolve) => {
      this.plan(at, resolve);
      this.rest();
    });
  }

  wait(milliseconds: number): Promise<void> {
    return this.until(new Date(this.at + milliseconds));
  }

  /** Runs everything there is until nobody has anything to do any more, or until `end`. */
  async run(end: Date): Promise<void> {
    for (let turn = this.first(end); turn; turn = this.first(end)) {
      // Nobody can plan anything for the past.
      this.at = Math.max(this.at, turn.at);
      const { take } = turn;
      await new Promise<void>((resolve) => {
        this.rest = resolve;
        take();
      });
      if (this.failure) throw this.failure.error;
      this.after();
    }
    this.at = Math.max(this.at, end.getTime());
  }

  private plan(at: Date, take: () => void): void {
    const turns = this.turns;
    turns.push({ at: at.getTime(), nth: (this.planned += 1), take });
    // A heap: each turn comes before the two below it.
    let place = turns.length - 1;
    while (place > 0) {
      const above = (place - 1) >> 1;
      if (!this.swap(above, place)) break;
      place = above;
    }
  }

  private first(end: Date): Turn | null {
    const turns = this.turns;
    const [next] = turns;
    if (!next || next.at > end.getTime()) return null;
    const last = turns.pop();
    if (last && turns.length > 0) {
      turns[0] = last;
      let place = 0;
      for (;;) {
        const [left, right] = [2 * place + 1, 2 * place + 2];
        const below = this.before(right, left) ? right : left;
        if (below >= turns.length || !this.swap(place, below)) break;
        place = below;
      }
    }
    return next;
  }

  private before(one: number, other: number): boolean {
    const [a, b] = [this.turns[one], this.turns[other]];
    return a !== undefined && b !== undefined && (a.at - b.at || a.nth - b.nth) < 0;
  }

  /** Puts two turns the right way round. False when they were. */
  private swap(above: number, below: number): boolean {
    if (!this.before(below, above)) return false;
    const [a, b] = [this.turns[above], this.turns[below]];
    if (!a || !b) return false;
    [this.turns[above], this.turns[below]] = [b, a];
    return true;
  }
}
