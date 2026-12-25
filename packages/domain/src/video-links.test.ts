import { describe, expect, it } from 'vitest';

import {
  afterLook,
  isStillMissing,
  linkHealth,
  linksIn,
  mayBeShort,
  type LinkLook,
  type LinkStatus,
  type VideoLinks,
} from './video-links';

const NOW = new Date('2026-12-24T18:00:00Z');
const MINUTE = 60_000;
const DAY = 1440;

describe('the links in a description (plan 10.2)', () => {
  it('are every address with its https://, each once and in order', () => {
    const description = [
      'Night one of Night Shift: Dubai 👻',
      'Get it here ➡ https://streamerpay.example/games/horror?code=MAYA&s=video-12',
      '',
      'Discord: https://discord.example/abc | Merch: HTTP://shop.example/maya#new',
      'Discord again: https://discord.example/abc',
      '00:00 Intro',
      'maya@example.test · streamerpay.example/c/maya · www.streamerpay.example/c/maya',
    ].join('\r\n');
    expect(linksIn(description)).toEqual([
      'https://streamerpay.example/games/horror?code=MAYA&s=video-12',
      'https://discord.example/abc',
      'HTTP://shop.example/maya#new',
    ]);
    expect(linksIn('')).toEqual([]);
  });

  it.each([
    ['Buy it (https://streamerpay.example/c/maya).', 'https://streamerpay.example/c/maya'],
    ['*https://streamerpay.example/c/maya*', 'https://streamerpay.example/c/maya'],
    ['https://streamerpay.example/c/maya!!!', 'https://streamerpay.example/c/maya'],
    ['"https://streamerpay.example/c/maya"', 'https://streamerpay.example/c/maya'],
    ['[https://streamerpay.example/c/maya]', 'https://streamerpay.example/c/maya'],
    ['https://streamerpay.example/c/mayaで買えます', 'https://streamerpay.example/c/maya'],
    ['こちら→https://streamerpay.example/c/maya。', 'https://streamerpay.example/c/maya'],
    ['https://wiki.example/Night_(film)', 'https://wiki.example/Night_(film)'],
    ['(see https://wiki.example/Night_(film))', 'https://wiki.example/Night_(film)'],
    ['https://a.example/?u=https://b.example/', 'https://a.example/?u=https://b.example/'],
  ])('end where the sentence goes on: %s', (text, link) => {
    expect(linksIn(text)).toEqual([link]);
  });

  it('are read in no time, whatever was written', () => {
    const start = performance.now();
    for (const nasty of [')', '.', '(', ').', 'https://', 'https://a)']) {
      linksIn(`https://a.example/${nasty.repeat(5_000)}`);
    }
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('whether a video may be a Short (P19)', () => {
  const never = { scheduledStartAt: null, startedAt: null, endedAt: null };
  const may = (durationSeconds: number | null, more = {}) =>
    mayBeShort({ broadcast: 'none', ...never, durationSeconds, ...more }, NOW);

  it('goes by its length, three minutes at most', () => {
    expect([may(15), may(180), may(181)]).toEqual([true, true, true]);
    expect([may(182), may(724)]).toEqual([false, false]);
    expect(may(null)).toBeNull();
  });

  it('says no while it is a stream or a premiere that is not over', () => {
    expect(may(null, { broadcast: 'live', startedAt: NOW })).toBe(false);
    expect(may(60, { broadcast: 'upcoming', scheduledStartAt: NOW })).toBe(false);
    expect(may(60, { startedAt: NOW, endedAt: NOW })).toBe(true);
  });
});

describe('one look after another (plan 10.4, 10.5)', () => {
  const NEW: VideoLinks = { isShort: false, status: 'unknown', codeInText: null, looks: 0 };
  /** Every state after these looks, with the minutes until the next one. */
  const through = (from: VideoLinks, looks: readonly LinkLook['found'][]) => {
    let state = from;
    return looks.map((found) => {
      const look: LinkLook = found === 'short' ? { found, codeInText: true } : { found };
      const { dueAt, ...next } = afterLook(state, look, NOW);
      state = next;
      return { ...next, next: (dueAt.getTime() - NOW.getTime()) / MINUTE };
    });
  };
  const statuses = (from: LinkStatus, looks: readonly LinkLook['found'][]) =>
    through({ ...NEW, status: from }, looks).map(({ status }) => status);

  it('a link that works is ok, or fixed after one was missing, and is looked at in 20 days', () => {
    expect(through(NEW, ['link'])).toEqual([{ ...NEW, status: 'ok', next: 20 * DAY }]);
    expect(statuses('unknown', ['link', 'none', 'link', 'link', 'none', 'link'])).toEqual(
      'ok missing fixed fixed missing fixed'.split(' '),
    );
  });

  it('with none it is missing at once, looked at soon, then daily for two weeks', () => {
    const states = through(
      NEW,
      Array.from({ length: 19 }, () => 'none' as const),
    );
    expect(new Set(states.map(({ status }) => status))).toEqual(new Set(['missing']));
    expect(states.map(({ next }) => next)).toEqual([
      ...[5, 10, 20],
      ...Array.from({ length: 14 }, () => DAY),
      ...[20 * DAY, 20 * DAY],
    ]);
    expect(states.at(-1)?.looks).toBe(19);
  });

  it('one that is missing is so still after the quick looks, 35 minutes later (10.4)', () => {
    const states = through(NEW, ['none', 'none', 'none', 'none', 'none']);
    expect(states.map(isStillMissing)).toEqual([false, false, false, true, true]);
    expect(states.slice(0, 3).reduce((sum, { next }) => sum + next, 0)).toBe(35);
    // Not while it works, nor when an edit has made it start again.
    expect(through(NEW, ['none', 'none', 'none', 'link', 'none']).map(isStillMissing)).toEqual([
      ...[false, false, false, false, false],
    ]);
    expect(isStillMissing({ status: 'unknown', looks: 4 })).toBe(false);
  });

  it('a link that gives no answer is missing within the hour, not before', () => {
    const states = through(NEW, ['silence', 'silence', 'silence', 'silence']);
    expect(states.map(({ status }) => status)).toEqual([
      ...['unknown', 'unknown', 'unknown', 'missing'],
    ]);
    // The looks that come before the last, one after the other.
    expect(states.slice(0, 3).reduce((sum, { next }) => sum + next, 0)).toBe(35);
    expect(statuses('missing', ['silence', 'silence'])).toEqual(['missing', 'missing']);
  });

  it('a link that has worked may give no answer for two days', () => {
    for (const worked of ['ok', 'fixed'] as const) {
      const states = through({ ...NEW, status: worked }, [
        ...['silence', 'silence', 'silence', 'silence', 'silence', 'silence'],
      ] as LinkLook['found'][]);
      expect(states.map(({ status }) => status)).toEqual([
        ...[worked, worked, worked, worked, worked],
        'missing',
      ]);
      const waited = states.slice(0, 5).reduce((sum, { next }) => sum + next, 0);
      expect(waited).toBe(35 + 2 * DAY);
    }
    // One look that finds it starts the count again.
    expect(through({ ...NEW, status: 'ok', looks: 5 }, ['link', 'silence'])).toMatchObject([
      { status: 'ok', looks: 0 },
      { status: 'ok', looks: 1 },
    ]);
  });

  it('nothing is ever missing of a Short, or of what may be one', () => {
    const short = { isShort: true, status: 'unknown', codeInText: true, looks: 0, next: 20 * DAY };
    for (const status of ['unknown', 'ok', 'missing', 'fixed'] as const) {
      expect(through({ ...NEW, status, looks: 4 }, ['short'])).toEqual([short]);
    }
    const unsaid = through(
      NEW,
      Array.from({ length: 30 }, () => 'nothing' as const),
    );
    expect(new Set(unsaid.map(({ status }) => status))).toEqual(new Set(['unknown']));
    expect(unsaid.at(-1)).toMatchObject({ isShort: false, looks: 30, next: 20 * DAY });
    // YouTube not saying it today does not make it any less of one.
    const before: VideoLinks = { ...NEW, isShort: true, codeInText: false };
    expect(through(before, ['nothing'])).toMatchObject([{ isShort: true, codeInText: false }]);
  });

  it('a video that turns out to be no Short after all loses what is said of one', () => {
    const before: VideoLinks = { ...NEW, isShort: true, codeInText: true };
    expect(through(before, ['silence'])).toMatchObject([
      { isShort: false, status: 'unknown', codeInText: null },
    ]);
    expect(through(before, ['none'])).toMatchObject([
      { isShort: false, status: 'missing', codeInText: null },
    ]);
    expect(through(before, ['link'])).toMatchObject([
      { isShort: false, status: 'ok', codeInText: null },
    ]);
  });
});

describe('what a streamer hears of a link (design 7.2)', () => {
  const heard = (isShort: boolean, looking: boolean) =>
    (['unknown', 'missing', 'ok', 'fixed'] as const).map((status) =>
      linkHealth({ status, isShort, looking }),
    );

  it('is Checking until we know, and while a link that is missing is looked for again', () => {
    expect(heard(false, false)).toEqual(['checking', 'missing', 'working', 'working']);
    expect(heard(false, true)).toEqual(['checking', 'checking', 'working', 'working']);
  });

  it('is Code only for a Short, whatever is under it (10.5)', () => {
    for (const looking of [true, false]) {
      expect(new Set(heard(true, looking))).toEqual(new Set(['code_only']));
    }
  });
});
