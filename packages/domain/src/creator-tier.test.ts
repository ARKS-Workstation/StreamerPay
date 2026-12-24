import { describe, expect, it } from 'vitest';

import { tierVerdict, type TierFacts } from './creator-tier';

const NOW = new Date('2026-12-24T18:00:00Z');
/** `n` days before now, and `ms` milliseconds more. */
const ago = (n: number, ms = 0) => new Date(NOW.getTime() - n * 86_400_000 - ms);

/** A channel that signed up just now, is years old, and published something last week. */
const REGULAR: TierFacts = {
  provedAt: NOW,
  madeAt: ago(900),
  activeAt: ago(7),
  showsAll: true,
  fraud: false,
};

describe('the tier of a channel (plan 9.2, P14)', () => {
  it.each<[string, Partial<TierFacts>, string]>([
    ['is full for an old channel that is active', {}, 'full'],
    ['is full from 30 days of age', { madeAt: ago(30) }, 'full'],
    ['is limited a moment before that', { madeAt: ago(30, -1) }, 'limited'],
    [
      'is limited for a young channel, however active',
      { madeAt: ago(2), activeAt: NOW },
      'limited',
    ],
    ['is full with a video 60 days ago', { activeAt: ago(60) }, 'full'],
    ['is limited a moment after that', { activeAt: ago(60, 1) }, 'limited'],
    ['is limited for a channel with nothing on it', { activeAt: null }, 'limited'],
    [
      'is limited for a young channel with nothing on it',
      { madeAt: ago(1), activeAt: null },
      'limited',
    ],
  ])('%s', (_what, facts, tier) => {
    expect(tierVerdict({ ...REGULAR, ...facts }, NOW)).toBe(tier);
  });

  it('goes by the age the channel had when it signed up, whenever that is looked at', () => {
    const signedUp = { ...REGULAR, provedAt: ago(40), activeAt: ago(1) };
    expect(tierVerdict({ ...signedUp, madeAt: ago(70) }, NOW)).toBe('full');
    expect(tierVerdict({ ...signedUp, madeAt: ago(69) }, NOW)).toBe('limited');
  });

  it('stays open while seeing no video does not mean that there was none', () => {
    const silent = { ...REGULAR, showsAll: false, activeAt: null };
    expect(tierVerdict(silent, NOW)).toBe('open');
    expect(tierVerdict({ ...silent, activeAt: ago(61) }, NOW)).toBe('open');
    // The age is known all the same.
    expect(tierVerdict({ ...silent, madeAt: ago(3) }, NOW)).toBe('limited');
    // The first stream we see answers it, and 60 days without one do too.
    expect(tierVerdict({ ...silent, provedAt: ago(59), activeAt: ago(0) }, NOW)).toBe('full');
    expect(tierVerdict({ ...silent, provedAt: ago(60, -1) }, NOW)).toBe('open');
    expect(tierVerdict({ ...silent, provedAt: ago(60) }, NOW)).toBe('limited');
  });

  it('stays open for a channel that its platform does not show', () => {
    const hidden = { ...REGULAR, madeAt: null };
    expect(tierVerdict(hidden, NOW)).toBe('open');
    expect(tierVerdict({ ...hidden, provedAt: ago(60) }, NOW)).toBe('limited');
  });

  it('is never full with a sign of fraud, and stays open for a founder to say it is none', () => {
    const flagged = { ...REGULAR, fraud: true };
    expect(tierVerdict(flagged, NOW)).toBe('open');
    expect(tierVerdict({ ...flagged, provedAt: ago(60) }, NOW)).toBe('limited');
    expect(tierVerdict({ ...flagged, madeAt: ago(3) }, NOW)).toBe('limited');
    expect(tierVerdict({ ...flagged, activeAt: null }, NOW)).toBe('limited');
  });
});
