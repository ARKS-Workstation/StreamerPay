import { describe, expect, it } from 'vitest';

import { samePersonName } from './index';

describe('two names of one person (plan 12.3, 13)', () => {
  it.each([
    ['Maya Lind', 'MAYA LIND'],
    ['Maya Lind', 'Lind, Maya'],
    ['Maya Lind', '  maya   lind '],
    ['Åsa Öberg-Dahl', 'ASA OBERG DAHL'],
    ['Søren Kjær', 'Soren Kjaer'],
    ['Мая Линд', 'МАЯ ЛИНД'],
  ])('%s and %s', (a, b) => {
    expect(samePersonName(a, b)).toBe(true);
    expect(samePersonName(b, a)).toBe(true);
  });

  it.each([
    ['Maya Lind', 'Maya Lindh'],
    ['Maya Lind', 'Maya K Lind'],
    ['Maya Lind', 'Leo Lind'],
    ['Maya Maya', 'Maya Lind'],
    // Too little to say anything.
    ['Maya', 'Maya'],
    ['', ''],
    ['Maya Lind', ''],
    ['–', '…'],
  ])('not %s and %s', (a, b) => {
    expect(samePersonName(a, b)).toBe(false);
  });
});
