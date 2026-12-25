import { describe, expect, it } from 'vitest';

import { Chance } from './chance';
import { nextTime } from './jobs';
import { HOUR, MINUTE, Timeline } from './timeline';

const START = new Date('2027-04-01T00:00:00Z');
const later = (milliseconds: number) => new Date(START.getTime() + milliseconds);

describe('the simulation’s clock', () => {
  it('gives everybody their turn at its moment, one at a time, in the order they were planned', async () => {
    const seen: string[] = [];
    let turns = 0;
    const time = new Timeline(START);
    time.after = () => void (turns += 1);
    const say = (what: string) => seen.push(`${what} ${(+time.now - +START) / MINUTE}`);
    time.join(later(3 * MINUTE), async () => {
      say('late');
    });
    time.join(START, async () => {
      say('a');
      await time.wait(5 * MINUTE);
      say('a again');
    });
    time.join(START, async () => {
      say('b');
      // Whatever somebody does for real, such as a query, belongs to their turn.
      await new Promise((done) => setTimeout(done, 5));
      time.join(time.now, async () => void say('c'));
      say('b still');
      await time.until(later(5 * MINUTE));
      say('b again');
    });
    await time.run(later(HOUR));
    expect(seen).toEqual([
      ...['a 0', 'b 0', 'b still 0', 'c 0', 'late 3', 'a again 5', 'b again 5'],
    ]);
    expect(turns).toBe(6);
    expect(time.now).toEqual(later(HOUR));
  });

  it('stops where it is told to, and goes on from there', async () => {
    const time = new Timeline(START);
    let ticks = 0;
    time.join(START, async () => {
      for (;;) {
        ticks += 1;
        await time.wait(MINUTE);
      }
    });
    await time.run(later(10 * MINUTE));
    expect(ticks).toBe(11);
    await time.run(later(12 * MINUTE));
    expect(ticks).toBe(13);
  });

  it('keeps thousands in their order', async () => {
    const chance = new Chance(4);
    const time = new Timeline(START);
    const seen: number[] = [];
    for (let nth = 0; nth < 3000; nth += 1) {
      const at = chance.whole(0, 500);
      time.join(later(at * MINUTE), async () => void seen.push(at));
    }
    await time.run(later(501 * MINUTE));
    expect(seen).toHaveLength(3000);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
  });

  it('ends with the error of whoever fails', async () => {
    const time = new Timeline(START);
    time.join(START, async () => {
      await time.wait(MINUTE);
      throw new Error('it broke');
    });
    await expect(time.run(later(HOUR))).rejects.toThrow('it broke');
  });
});

describe('chance', () => {
  it('is the same again with the same seed, and another with another', () => {
    const draws = (seed: number) => {
      const chance = new Chance(seed);
      return Array.from({ length: 20 }, () => chance.whole(1, 1000));
    };
    expect(draws(7)).toEqual(draws(7));
    expect(draws(7)).not.toEqual(draws(8));
  });

  it('has draws of its own for each thing', () => {
    const one = new Chance(7);
    const other = new Chance(7);
    for (let i = 0; i < 5; i += 1) other.next();
    expect(one.apart('buyer 3').next()).toBe(other.apart('buyer 3').next());
    expect(one.apart('buyer 3').next()).not.toBe(one.apart('buyer 4').next());
  });

  it('keeps to its weights and ends', () => {
    const chance = new Chance(1);
    const drawn = Array.from({ length: 10_000 }, () =>
      chance.weighted([
        ['a', 9],
        ['b', 1],
      ]),
    );
    const share = drawn.filter((one) => one === 'b').length / drawn.length;
    expect(share).toBeGreaterThan(0.08);
    expect(share).toBeLessThan(0.12);
    const whole = Array.from({ length: 1000 }, () => chance.whole(3, 5));
    expect(new Set(whole)).toEqual(new Set([3, 4, 5]));
  });
});

describe('the timetable of the worker’s jobs', () => {
  it('reads every schedule that they have', () => {
    const at = (cron: string, after: string) =>
      nextTime(cron, new Date(`2027-04-${after}Z`))
        .toISOString()
        .slice(8, 16);
    expect(at('* * * * *', '01T00:00:00')).toBe('01T00:01');
    expect(at('*/10 * * * *', '01T00:10:00')).toBe('01T00:20');
    expect(at('4-59/10 * * * *', '01T00:54:30')).toBe('01T01:04');
    expect(at('7 * * * *', '01T00:07:00')).toBe('01T01:07');
    expect(at('23 5 * * *', '01T06:00:00')).toBe('02T05:23');
    expect(at('0 7 * * 1', '01T00:00:00')).toBe('05T07:00');
    expect(() => nextTime('* * *', START)).toThrow('no schedule');
  });
});
