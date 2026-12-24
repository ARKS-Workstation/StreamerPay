import { describe, expect, it } from 'vitest';

import {
  broadcastState,
  maybeLiveUntil,
  nextBroadcastCheck,
  type BroadcastFacts,
} from './youtube-live';

const NOW = new Date('2026-12-24T18:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const hours = (n: number) => minutes(n * 60);

const video = (given: Partial<BroadcastFacts> = {}): BroadcastFacts => ({
  ...{ broadcast: 'none', scheduledStartAt: null, startedAt: null, endedAt: null },
  ...given,
});

const AWAITED: Partial<BroadcastFacts> = { broadcast: 'upcoming', scheduledStartAt: minutes(-3) };

describe('streams and premieres on YouTube (plan 10.2)', () => {
  it.each<[string, Partial<BroadcastFacts>, 'live' | 'upcoming' | null]>([
    ['an upload', {}, null],
    ['one that is announced', { broadcast: 'upcoming', scheduledStartAt: hours(2) }, 'upcoming'],
    ['one that never began', { broadcast: 'upcoming', scheduledStartAt: hours(-90) }, 'upcoming'],
    ['one YouTube marks as live', { broadcast: 'live', startedAt: hours(-1) }, 'live'],
    ['one that runs day and night', { broadcast: 'live', startedAt: hours(-900) }, 'live'],
    ['one marked as live with no start', { broadcast: 'live' }, 'live'],
    ['one that began and has not ended', { startedAt: hours(-11) }, 'live'],
    ['one just begun, still marked as announced', { ...AWAITED, startedAt: minutes(-1) }, 'live'],
    ['one whose end was never put down', { startedAt: hours(-12) }, null],
    ['one that is over', { startedAt: hours(-2), endedAt: hours(-1) }, null],
    ['one that has just ended', { broadcast: 'live', endedAt: minutes(-1) }, null],
  ])('%s', (_what, given, expected) => {
    expect(broadcastState(video(given), NOW)).toBe(expected);
  });

  it('are looked at every five minutes when they are live, or their time is near', () => {
    const next = (given: Partial<BroadcastFacts>) => nextBroadcastCheck(video(given), NOW);
    expect(next({ broadcast: 'live', startedAt: hours(-50) })).toEqual(minutes(5));
    for (const time of [hours(3), minutes(4), NOW, hours(-3)]) {
      expect(next({ broadcast: 'upcoming', scheduledStartAt: time })).toEqual(minutes(5));
    }
    // A waiting room months ahead, a stream that never began, and one without a time.
    for (const time of [hours(3.1), hours(4_000), hours(-3.1), hours(-4_000), null]) {
      expect(next({ broadcast: 'upcoming', scheduledStartAt: time })).toEqual(hours(1));
    }
  });

  it('may have their streamer live from an hour before the announced time until three after', () => {
    const until = (scheduledStartAt: Date | null, given: Partial<BroadcastFacts> = {}) =>
      maybeLiveUntil(video({ broadcast: 'upcoming', scheduledStartAt, ...given }), NOW);
    expect(until(minutes(61))).toBeNull();
    expect(until(minutes(60))).toEqual(hours(4));
    expect(until(minutes(-179))).toEqual(minutes(1));
    expect(until(hours(-3))).toBeNull();
    expect(until(null)).toBeNull();
    // Once it has begun, or is over, that is known for sure.
    expect(until(minutes(-10), { broadcast: 'live', startedAt: NOW })).toBeNull();
    expect(until(minutes(-10), { broadcast: 'none', endedAt: NOW })).toBeNull();
  });
});
