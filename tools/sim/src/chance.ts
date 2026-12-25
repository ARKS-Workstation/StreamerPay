/**
 * Chance that can be had again: the same seed gives the same month, so that one that went wrong can
 * be looked at as often as it takes (mulberry32).
 */
export class Chance {
  private state: number;

  constructor(readonly seed: number) {
    this.state = Math.imul(seed, 0x9e3779b1);
  }

  /** At least 0, and less than 1. */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  }

  /** Whether something happens that does so with this probability. */
  happens(probability: number): boolean {
    return this.next() < probability;
  }

  /** A whole number, both ends included. */
  whole(from: number, to: number): number {
    return from + Math.floor(this.next() * (to - from + 1));
  }

  /** One of these. */
  one<T>(options: readonly T[]): T {
    const option = options[Math.floor(this.next() * options.length)];
    if (option === undefined) throw new Error('there is nothing to choose from');
    return option;
  }

  /** One of these, each as likely as its weight. */
  weighted<T>(options: readonly (readonly [option: T, weight: number])[]): T {
    let left = this.next() * options.reduce((sum, [, weight]) => sum + weight, 0);
    for (const [option, weight] of options) {
      left -= weight;
      if (left < 0) return option;
    }
    return this.one(options)[0];
  }

  /**
   * Chance of its own for one thing, by its name: however much that draws, everything else happens as
   * it did before.
   */
  apart(name: string): Chance {
    let seed = this.seed;
    for (const letter of name) seed = Math.imul(seed ^ letter.charCodeAt(0), 0x01000193);
    return new Chance(seed);
  }
}
