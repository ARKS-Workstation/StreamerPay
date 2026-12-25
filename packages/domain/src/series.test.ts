import { describe, expect, it } from 'vitest';

import { seriesStall, type TrackedContent } from './series';

const day = (days: number, hour = 19) =>
  new Date(Date.UTC(2027, 0, 1) + days * 86_400_000 + hour * 3_600_000);

/** Something about our games on a day, over two hours later, named after the day. */
const on = (days: number, given: Partial<TrackedContent> = {}): TrackedContent => ({
  ...{ id: `day ${days}`, game: 'horror', lastChapter: false },
  ...{ at: day(days), endedAt: day(days, 21) },
  ...given,
});
const since = (...content: TrackedContent[]) => seriesStall(content)?.since;

/** When a series has come to a stop (plan 11.4, P24). */
describe('a series that came to a stop', () => {
  it('takes two streams or videos of one game, and then fourteen days without any', () => {
    expect(seriesStall([])).toBeNull();
    expect(seriesStall([on(0)])).toBeNull();
    expect(seriesStall([on(0), on(1, { game: 'cozy' })])).toBeNull();
    expect(seriesStall([on(0), on(1)])).toEqual({
      ...{ game: 'horror', lastId: 'day 1', lastAt: day(1, 21), since: day(15, 21) },
    });
  });

  it('takes one in which they came to the last chapter', () => {
    expect(seriesStall([on(0, { lastChapter: true })])).toMatchObject({
      ...{ game: 'horror', since: day(14, 21) },
    });
  });

  it('waits for twice their usual gap, if that is longer', () => {
    expect(since(on(0), on(7))).toEqual(day(21, 21));
    expect(since(on(0), on(8))).toEqual(day(24, 21));
    // The middle of 1, 10 and 10 days, of 1, 2, 10 and 11, and of 1, 8, 10 and 11.
    expect(since(on(0), on(1), on(11), on(21))).toEqual(day(41, 21));
    expect(since(on(0), on(1), on(3), on(13), on(24))).toEqual(day(38, 21));
    expect(since(on(0), on(1), on(9), on(19), on(30))).toEqual(day(48, 21));
  });

  it('counts the days they had something on, not each thing, and everything about our games', () => {
    const twice = [on(0), on(0, { id: 'its video', at: day(0, 23), endedAt: day(0, 23) })];
    expect(since(...twice)).toEqual(day(14, 23));
    expect(since(...twice, on(10))).toEqual(day(30, 21));
    // Nor is a stream about the game alone, once they had one about another.
    const other = seriesStall([on(0), on(1), on(9, { game: 'cozy' }), on(20, { game: null })]);
    expect(other).toMatchObject({ game: 'horror', lastId: 'day 20', since: day(36, 21) });
  });

  it('is about the game they had a series of last, in whichever order it is given', () => {
    const both = [
      ...[on(0), on(1), on(2, { game: 'cozy' }), on(3, { game: 'cozy' })],
      ...[on(4, { game: 'racing' })],
    ];
    expect(seriesStall(both)).toMatchObject({ game: 'cozy', lastId: 'day 4' });
    expect(seriesStall([...both].reverse())).toMatchObject({ game: 'cozy', lastId: 'day 4' });
    expect(seriesStall([...both, on(5)])).toMatchObject({ game: 'horror', lastId: 'day 5' });
  });

  it('is none while they are on, and counts from the end of a long stream', () => {
    expect(seriesStall([on(0), on(1), on(2, { endedAt: null })])).toBeNull();
    // A video came out while they were still on.
    const stream = on(1, { endedAt: day(2, 9) });
    const video = on(1, { id: 'a video', at: day(1, 23), endedAt: day(1, 23) });
    expect(seriesStall([stream, video])).toMatchObject({ lastId: 'day 1', since: day(16, 9) });
  });
});
